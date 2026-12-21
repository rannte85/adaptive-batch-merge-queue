import type {
  CiProvider,
  GitProvider,
  Notifier,
  RepairDispatcher,
  StateStore,
} from "./adapters/interfaces.js";
import { BISECTION_PRIORITY_BOOST, inferSiblingCulprit, splitBatch } from "./bisector.js";
import { validateCheckNames } from "./check-guard.js";
import { decideSinglePrFailure } from "./circuit-breaker.js";
import { withPrLock } from "./lock.js";
import { MetricsTracker } from "./metrics.js";
import { evaluateReadiness, selectNextBatch, sortCandidates, type CandidateItem } from "./planner.js";
import { assertTransition } from "./state-machine.js";
import { buildTreeCacheKey, lookupTreeCache, recordTreePass } from "./tree-cache.js";
import {
  resolveBatchRequiredChecks,
  resolveEntryRequiredChecks,
  type Batch,
  type CiResult,
  type EngineRuntimeSnapshot,
  type IncomingEvent,
  type PersistedBatchBisectMeta,
  type PersistedBisectionUnit,
  type PrLifecycleState,
  type PrStateRecord,
  type QueueConfig,
  type QueueMetrics,
  type TickSummary,
} from "./types.js";

export interface EngineDependencies {
  config: QueueConfig;
  envFingerprint: string;
  git: GitProvider;
  ci: CiProvider;
  store: StateStore;
  repair: RepairDispatcher;
  notifier: Notifier;
  clock?: () => number;
}

export class QueueEngine {
  private readonly config: QueueConfig;
  private readonly envFingerprint: string;
  private readonly git: GitProvider;
  private readonly ci: CiProvider;
  private readonly store: StateStore;
  private readonly repair: RepairDispatcher;
  private readonly notifier: Notifier;
  private readonly clock: () => number;
  private readonly metrics = new MetricsTracker();
  private readonly writerId = "queue-engine";

  private hydrated = false;
  private batchSeq = 0;
  private bisectUnitSeq = 0;
  private readonly bisectionQueue: PersistedBisectionUnit[] = [];
  private readonly batchToBisectMeta = new Map<string, PersistedBatchBisectMeta>();

  constructor(deps: EngineDependencies) {
    const allProtectedChecks = [
      ...deps.config.requiredCheckNames,
      ...resolveEntryRequiredChecks(deps.config),
      ...resolveBatchRequiredChecks(deps.config),
    ];
    validateCheckNames(allProtectedChecks, deps.config.manualWorkflowJobNames);
    if (
      deps.config.maxBatchSize < 1 ||
      deps.config.minBatchSize < 1 ||
      deps.config.minBatchSize > deps.config.maxBatchSize
    ) {
      throw new RangeError("Invalid QueueConfig batch size bounds");
    }
    this.config = deps.config;
    this.envFingerprint = deps.envFingerprint;
    this.git = deps.git;
    this.ci = deps.ci;
    this.store = deps.store;
    this.repair = deps.repair;
    this.notifier = deps.notifier;
    this.clock = deps.clock ?? Date.now;
  }

  public getMetrics(): QueueMetrics {
    return this.metrics.snapshot();
  }

  private async ensureHydrated(): Promise<void> {
    if (this.hydrated) {
      return;
    }
    this.hydrated = true;
    if (!this.store.getRuntimeSnapshot) {
      return;
    }
    const snap = await this.store.getRuntimeSnapshot();
    if (!snap) {
      return;
    }
    this.batchSeq = snap.batchSeq;
    this.bisectUnitSeq = snap.bisectUnitSeq;
    this.bisectionQueue.length = 0;
    for (const u of snap.bisectionQueue) {
      this.bisectionQueue.push({
        ...u,
        prIds: [...u.prIds],
        parentPrIds: [...u.parentPrIds],
        parentFailedChecks: [...u.parentFailedChecks],
      });
    }
    this.batchToBisectMeta.clear();
    for (const [batchId, meta] of Object.entries(snap.batchToBisectMeta)) {
      this.batchToBisectMeta.set(batchId, {
        ...meta,
        parentPrIds: [...meta.parentPrIds],
        parentFailedChecks: [...meta.parentFailedChecks],
        leftPrIds: [...meta.leftPrIds],
      });
    }
    this.metrics.hydrate({
      metrics: snap.metrics,
      autoRecoveryCandidates: snap.autoRecoveryCandidates,
      humanEscalatedHistory: snap.humanEscalatedHistory,
    });
  }

  private async persistRuntime(): Promise<void> {
    if (!this.store.saveRuntimeSnapshot) {
      return;
    }
    const mState = this.metrics.exportState();
    const metaObj: Record<string, PersistedBatchBisectMeta> = {};
    for (const [k, v] of this.batchToBisectMeta.entries()) {
      metaObj[k] = {
        ...v,
        parentPrIds: [...v.parentPrIds],
        parentFailedChecks: [...v.parentFailedChecks],
        leftPrIds: [...v.leftPrIds],
      };
    }
    const snapshot: EngineRuntimeSnapshot = {
      batchSeq: this.batchSeq,
      bisectUnitSeq: this.bisectUnitSeq,
      bisectionQueue: this.bisectionQueue.map((u) => ({
        ...u,
        prIds: [...u.prIds],
        parentPrIds: [...u.parentPrIds],
        parentFailedChecks: [...u.parentFailedChecks],
      })),
      batchToBisectMeta: metaObj,
      metrics: mState.metrics,
      autoRecoveryCandidates: mState.autoRecoveryCandidates,
      humanEscalatedHistory: mState.humanEscalatedHistory,
    };
    await this.store.saveRuntimeSnapshot(snapshot);
  }

  public async onEvent(event: IncomingEvent): Promise<void> {
    await this.ensureHydrated();
    try {
      switch (event.type) {
        case "ci_pass":
        case "review_approved":
        case "manual_enqueue": {
          await this.tryEnqueuePr(event.prId);
          return;
        }
        case "review_revoked": {
          await this.handleReviewRevoked(event.prId, event.isHuman);
          return;
        }
        case "pr_updated": {
          await this.handlePrUpdated(event.prId, event.headSha);
          return;
        }
        case "base_updated": {
          if (event.targetBranch === this.config.targetBranch && this.config.cancelStaleBatches) {
            await this.handleBaseUpdated(event.newBaseSha);
          }
          return;
        }
      }
    } finally {
      await this.persistRuntime();
    }
  }

  public async tick(): Promise<TickSummary> {
    await this.ensureHydrated();
    const summary: TickSummary = {
      polledBatchIds: [],
      mergedPrIds: [],
      quarantinedPrIds: [],
      escalatedPrIds: [],
    };

    try {
      // Step A: Poll all active TESTING batches
      const activeBatches = await this.store.listActiveBatches(this.config.targetBranch);
      for (const batch of activeBatches) {
        if (batch.status !== "TESTING" || !batch.ciRunId) {
          continue;
        }
        let ciResult: CiResult;
        try {
          ciResult = await this.ci.getRunStatus(batch.ciRunId);
        } catch {
          // CI run is still in progress
          continue;
        }
        summary.polledBatchIds.push(batch.id);
        await this.resolveCompletedBatch(batch, ciResult, summary);
      }

      // Step B: Determine next candidate batch (pinned bisection/flaky units run first, then sorted ENQUEUED pool)
      const currentBaseSha = await this.git.getTargetBaseSha(this.config.targetBranch);
      const remainingActive = await this.store.listActiveBatches(this.config.targetBranch);

      const nextPlan = await this.planNextSelection();
      if (!nextPlan || nextPlan.prIds.length === 0) {
        if (this.config.cancelStaleBatches) {
          for (const active of remainingActive) {
            if (active.baseSha !== currentBaseSha) {
              await this.supersedeOrCancelBatch(active, "base_sha_outdated", true);
            }
          }
        }
        return summary;
      }

      // Step C: Check if an active batch is running and whether it should be superseded
      if (remainingActive.length > 0) {
        if (!this.config.cancelStaleBatches) {
          return summary;
        }
        const nextMaxPriority = nextPlan.maxEffectivePriority;
        let preemptedAll = true;
        for (const active of remainingActive) {
          const activeMaxPriority = await this.computeBatchMaxPriority(active.prIds);
          const hasFresherBase = active.baseSha !== currentBaseSha;
          const hasHigherPriority = nextMaxPriority > activeMaxPriority;
          if (hasFresherBase || hasHigherPriority) {
            await this.supersedeOrCancelBatch(
              active,
              hasFresherBase ? "fresher_base_sha" : "preempted_by_higher_priority",
              true,
            );
          } else {
            preemptedAll = false;
          }
        }
        if (!preemptedAll) {
          return summary;
        }
      }

      if (nextPlan.bisectUnitId !== undefined) {
        this.removeBisectUnit(nextPlan.bisectUnitId);
      }

      const launchCandidates =
        nextPlan.bisectUnitId !== undefined
          ? nextPlan
          : (await this.planNextSelection()) ?? nextPlan;
      if (nextPlan.bisectUnitId === undefined && launchCandidates.bisectUnitId !== undefined) {
        this.removeBisectUnit(launchCandidates.bisectUnitId);
      }

      // Step D & Step E: Build integration branch (dropping any merge-conflicting PRs) & check tree-cache / run CI
      await this.launchBatch(
        launchCandidates.prIds,
        currentBaseSha,
        launchCandidates.bisectMeta,
        launchCandidates.attempt ?? 1,
        summary,
      );

      return summary;
    } finally {
      await this.persistRuntime();
    }
  }

  public async confirmNativeMerge(prId: string): Promise<void> {
    await this.ensureHydrated();
    try {
      await withPrLock(this.store, prId, this.writerId, this.config.lockTtlMs, async () => {
        const record = await this.getOrCreateRecord(prId);
        if (record.state !== "MERGING_NATIVE") {
          assertTransition(prId, record.state, "MERGED");
        }
        await this.transitionRecord(record, "MERGED", {
          activeBatchId: undefined,
          priorityBoost: 0,
        });
        this.metrics.recordMerged([prId]);
        await this.notifier.notify({
          type: "pr_merged",
          prId,
          mode: "hybrid",
          timestamp: this.clock(),
        });
      });
    } finally {
      await this.persistRuntime();
    }
  }

  public async evictFromNativeMerge(prId: string, reason: string, escalate = true): Promise<void> {
    await this.ensureHydrated();
    try {
      await withPrLock(this.store, prId, this.writerId, this.config.lockTtlMs, async () => {
        const record = await this.getOrCreateRecord(prId);
        if (escalate) {
          await this.transitionRecord(record, "ESCALATED", {
            activeBatchId: undefined,
            priorityBoost: 0,
            lastError: reason,
          });
          this.metrics.recordHumanEscalation(prId);
          await this.notifier.notify({
            type: "pr_escalated",
            prId,
            reason,
            timestamp: this.clock(),
          });
        } else {
          await this.transitionRecord(record, "QUARANTINED", {
            activeBatchId: undefined,
            priorityBoost: 0,
            lastError: reason,
          });
          this.metrics.markAutoRepairDispatched(prId);
          await this.repair.dispatchRepair(prId, reason, record.lastFailedChecks);
          await this.notifier.notify({
            type: "pr_quarantined",
            prId,
            reason,
            failedChecks: record.lastFailedChecks,
            timestamp: this.clock(),
          });
        }
      });
    } finally {
      await this.persistRuntime();
    }
  }

  public async resetEscalatedPr(prId: string): Promise<void> {
    await this.ensureHydrated();
    try {
      await withPrLock(this.store, prId, this.writerId, this.config.lockTtlMs, async () => {
        const record = await this.getOrCreateRecord(prId);
        await this.transitionRecord(record, "WAITING", {
          retryCount: 0,
          flakyRetryCount: 0,
          priorityBoost: 0,
          activeBatchId: undefined,
          lastError: undefined,
          lastFailedChecks: [],
        });
      });
    } finally {
      await this.persistRuntime();
    }
  }

  // ---------------------------------------------------------------------------
  // Event Handlers
  // ---------------------------------------------------------------------------

  private async tryEnqueuePr(prId: string): Promise<void> {
    await withPrLock(this.store, prId, this.writerId, this.config.lockTtlMs, async () => {
      const pr = await this.git.getPullRequest(prId);
      const record = await this.getOrCreateRecord(prId, pr.headSha);
      if (record.state !== "WAITING") {
        return;
      }
      const readiness = evaluateReadiness(pr, this.config);
      if (!readiness.ready) {
        await this.store.saveState({
          ...record,
          lastKnownHeadSha: pr.headSha,
          lastError: readiness.reason,
          updatedAt: this.clock(),
        });
        return;
      }
      await this.transitionRecord(record, "ENQUEUED", {
        lastKnownHeadSha: pr.headSha,
        lastError: undefined,
      });
      this.metrics.recordEnqueued();
      await this.notifier.notify({
        type: "pr_enqueued",
        prId,
        timestamp: this.clock(),
      });
    });
  }

  private async handleReviewRevoked(prId: string, isHuman: boolean): Promise<void> {
    if (this.config.approvalPolicy === "human_only" && !isHuman) {
      return;
    }

    let batchToCancelId: string | undefined;
    await withPrLock(this.store, prId, this.writerId, this.config.lockTtlMs, async () => {
      const pr = await this.git.getPullRequest(prId);
      const readiness = evaluateReadiness(pr, this.config);
      if (readiness.ready) {
        return;
      }

      const record = await this.getOrCreateRecord(prId, pr.headSha);
      this.purgePrFromBisectionUnits(prId);

      if (record.state === "BISECTING") {
        await this.transitionRecord(record, "ENQUEUED", { priorityBoost: 0 });
        const refreshed = await this.getOrCreateRecord(prId);
        await this.transitionRecord(refreshed, "WAITING", {
          activeBatchId: undefined,
          lastError: readiness.reason ?? "approval_revoked",
        });
        return;
      }

      if (record.state === "ENQUEUED" || record.state === "BATCHED" || record.state === "TESTING") {
        batchToCancelId = record.activeBatchId;
        await this.transitionRecord(record, "WAITING", {
          activeBatchId: undefined,
          priorityBoost: 0,
          lastError: readiness.reason ?? "approval_revoked",
        });
      }
    });

    if (batchToCancelId !== undefined) {
      const batch = await this.store.getBatch(batchToCancelId);
      if (batch && (batch.status === "PENDING" || batch.status === "TESTING")) {
        await this.supersedeOrCancelBatch(batch, `review_revoked:${prId}`, false, prId);
      }
    }
  }

  private async handlePrUpdated(prId: string, newHeadSha: string): Promise<void> {
    let batchToCancelId: string | undefined;
    await withPrLock(this.store, prId, this.writerId, this.config.lockTtlMs, async () => {
      const record = await this.getOrCreateRecord(prId);
      const headChanged =
        record.lastKnownHeadSha !== undefined ? record.lastKnownHeadSha !== newHeadSha : true;

      const resetPatch: Partial<PrStateRecord> = headChanged
        ? {
            retryCount: 0,
            flakyRetryCount: 0,
            priorityBoost: 0,
            lastError: undefined,
            lastFailedChecks: [],
            lastKnownHeadSha: newHeadSha,
          }
        : { lastKnownHeadSha: newHeadSha };

      if (headChanged) {
        this.purgePrFromBisectionUnits(prId);
      }

      if (record.state === "QUARANTINED") {
        await this.transitionRecord(record, "WAITING", {
          ...resetPatch,
          activeBatchId: undefined,
        });
        return;
      }

      if (headChanged && record.state === "BISECTING") {
        await this.transitionRecord(record, "ENQUEUED", resetPatch);
        const refreshed = await this.getOrCreateRecord(prId);
        await this.transitionRecord(refreshed, "WAITING", {
          ...resetPatch,
          activeBatchId: undefined,
        });
        return;
      }

      if (
        headChanged &&
        (record.state === "ENQUEUED" || record.state === "BATCHED" || record.state === "TESTING")
      ) {
        batchToCancelId = record.activeBatchId;
        await this.transitionRecord(record, "WAITING", {
          ...resetPatch,
          activeBatchId: undefined,
        });
        return;
      }

      await this.store.saveState({
        ...record,
        ...resetPatch,
        updatedAt: this.clock(),
      });
    });

    if (batchToCancelId !== undefined) {
      const batch = await this.store.getBatch(batchToCancelId);
      if (batch && (batch.status === "PENDING" || batch.status === "TESTING")) {
        await this.supersedeOrCancelBatch(batch, `pr_updated:${prId}`, false, prId);
      }
    }
  }

  private async handleBaseUpdated(newBaseSha: string): Promise<void> {
    for (let i = this.bisectionQueue.length - 1; i >= 0; i -= 1) {
      const unit = this.bisectionQueue[i];
      if (unit && unit.parentBaseSha !== newBaseSha) {
        this.bisectionQueue.splice(i, 1);
        for (const prId of unit.prIds) {
          await withPrLock(this.store, prId, this.writerId, this.config.lockTtlMs, async () => {
            const rec = await this.getOrCreateRecord(prId);
            if (rec.state === "BISECTING") {
              await this.transitionRecord(rec, "ENQUEUED", { activeBatchId: undefined });
            }
          });
        }
      }
    }

    const activeBatches = await this.store.listActiveBatches(this.config.targetBranch);
    for (const batch of activeBatches) {
      if (batch.baseSha !== newBaseSha) {
        await this.supersedeOrCancelBatch(batch, "base_updated", true);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Batch Resolution & Bisection
  // ---------------------------------------------------------------------------

  private async resolveCompletedBatch(
    batch: Batch,
    ciResult: CiResult,
    summary: TickSummary,
  ): Promise<void> {
    const bisectMeta = this.batchToBisectMeta.get(batch.id);
    this.batchToBisectMeta.delete(batch.id);

    if (ciResult.status === "passed") {
      await recordTreePass(this.store, {
        targetBranch: batch.targetBranch,
        treeSha: batch.combinedTreeSha,
        envFingerprint: batch.envFingerprint,
        durationMs: ciResult.durationMs,
        sourceRunId: ciResult.runId,
        cachedAt: this.clock(),
      });
      await this.commitPassingBatch(batch, summary);
      await this.safeDeleteBranch(batch.integrationBranch);

      if (bisectMeta?.rightUnitId !== undefined) {
        await this.tryInferRightSiblingCulprit(bisectMeta, batch.baseSha, summary);
      }
      return;
    }

    await this.safeDeleteBranch(batch.integrationBranch);

    if (ciResult.status === "cancelled") {
      await this.store.saveBatch({ ...batch, status: "CANCELLED" });
      for (const prId of batch.prIds) {
        await withPrLock(this.store, prId, this.writerId, this.config.lockTtlMs, async () => {
          const rec = await this.getOrCreateRecord(prId);
          if (rec.state === "TESTING" || rec.state === "BATCHED") {
            await this.transitionRecord(rec, "ENQUEUED", { activeBatchId: undefined });
          }
        });
      }
      return;
    }

    await this.store.saveBatch({ ...batch, status: "FAILED" });

    // Multi-PR batch handling
    if (batch.prIds.length > 1) {
      // Flaky batch retry: pin exact batch composition (both top-level & sub-batches) for 1 retry
      if (ciResult.status === "flaky") {
        const records = await Promise.all(batch.prIds.map((id) => this.getOrCreateRecord(id)));
        const canRetryFlaky = records.every((r) => r.flakyRetryCount < this.config.flakyRetryLimit);
        if (canRetryFlaky) {
          this.metrics.recordFlakyRetry(batch.prIds);
          for (const prId of batch.prIds) {
            await withPrLock(this.store, prId, this.writerId, this.config.lockTtlMs, async () => {
              const rec = await this.getOrCreateRecord(prId);
              if (rec.state === "TESTING") {
                await this.transitionRecord(rec, "ENQUEUED", {
                  flakyRetryCount: rec.flakyRetryCount + 1,
                  activeBatchId: undefined,
                  lastFailedChecks: ciResult.failedCheckNames,
                });
              }
            });
          }

          const retryUnitId = `bisect-unit-${String(++this.bisectUnitSeq)}`;
          this.bisectionQueue.unshift({
            id: retryUnitId,
            prIds: [...batch.prIds],
            parentBatchId: bisectMeta?.parentBatchId ?? batch.id,
            parentPrIds: bisectMeta?.parentPrIds ?? [...batch.prIds],
            parentBaseSha: bisectMeta?.parentBaseSha ?? batch.baseSha,
            parentFailedChecks: [...ciResult.failedCheckNames],
            ...(bisectMeta?.rightUnitId !== undefined
              ? { siblingRightUnitId: bisectMeta.rightUnitId }
              : {}),
            attempt: batch.attempt + 1,
          });
          return;
        }
      }

      // Adaptive Bisection: 6 -> [3, 3] -> [2, 1] -> [1, 1]
      const { left, right } = splitBatch(batch.prIds);
      this.metrics.recordBisection();

      for (const prId of batch.prIds) {
        await withPrLock(this.store, prId, this.writerId, this.config.lockTtlMs, async () => {
          const rec = await this.getOrCreateRecord(prId);
          if (rec.state === "TESTING") {
            await this.transitionRecord(rec, "BISECTING", {
              priorityBoost: Math.max(rec.priorityBoost, BISECTION_PRIORITY_BOOST),
              activeBatchId: undefined,
              lastFailedChecks: ciResult.failedCheckNames,
            });
          }
        });
      }

      const leftUnitId = `bisect-unit-${String(++this.bisectUnitSeq)}`;
      const rightUnitId = `bisect-unit-${String(++this.bisectUnitSeq)}`;
      const linkSibling =
        ciResult.status === "failed" &&
        batch.prIds.length === 2 &&
        left.length === 1 &&
        right.length === 1 &&
        this.config.inferSingleCulpritWhenSiblingPasses;

      const rightUnit: PersistedBisectionUnit = {
        id: rightUnitId,
        prIds: right,
        parentBatchId: batch.id,
        parentPrIds: [...batch.prIds],
        parentBaseSha: batch.baseSha,
        parentFailedChecks: [...ciResult.failedCheckNames],
      };
      const leftUnit: PersistedBisectionUnit = {
        id: leftUnitId,
        prIds: left,
        parentBatchId: batch.id,
        parentPrIds: [...batch.prIds],
        parentBaseSha: batch.baseSha,
        parentFailedChecks: [...ciResult.failedCheckNames],
        ...(linkSibling ? { siblingRightUnitId: rightUnitId } : {}),
      };

      this.bisectionQueue.unshift(leftUnit, rightUnit);

      await this.notifier.notify({
        type: "batch_bisected",
        parentBatchId: batch.id,
        leftPrIds: left,
        rightPrIds: right,
        timestamp: this.clock(),
      });
      return;
    }

    // Single-PR batch (n === 1) failure classification via Circuit Breaker
    const singlePrId = batch.prIds[0];
    if (singlePrId !== undefined) {
      await this.applySinglePrFailure(singlePrId, ciResult, summary);
    }
  }

  private async tryInferRightSiblingCulprit(
    bisectMeta: PersistedBatchBisectMeta,
    leftVerifiedBaseSha: string,
    summary: TickSummary,
  ): Promise<void> {
    if (!bisectMeta.rightUnitId) {
      return;
    }
    const rightUnitIdx = this.bisectionQueue.findIndex((u) => u.id === bisectMeta.rightUnitId);
    if (rightUnitIdx === -1) {
      return;
    }
    const rightUnit = this.bisectionQueue[rightUnitIdx];
    if (!rightUnit) {
      return;
    }

    const culpritPrId = inferSiblingCulprit({
      parentPrIds: bisectMeta.parentPrIds,
      parentBaseSha: bisectMeta.parentBaseSha,
      currentBaseSha: leftVerifiedBaseSha,
      leftPrIds: bisectMeta.leftPrIds,
      rightPrIds: rightUnit.prIds,
      leftPassed: true,
      inferEnabled: this.config.inferSingleCulpritWhenSiblingPasses,
    });

    if (!culpritPrId) {
      return;
    }

    this.bisectionQueue.splice(rightUnitIdx, 1);
    const syntheticCiResult: CiResult = {
      runId: `inferred-from-${bisectMeta.parentBatchId}`,
      status: "failed",
      failedCheckNames: bisectMeta.parentFailedChecks,
      durationMs: 0,
    };
    await this.applySinglePrFailure(culpritPrId, syntheticCiResult, summary, "inferred_from_sibling_pass");
  }

  private async applySinglePrFailure(
    prId: string,
    ciResult: CiResult,
    summary: TickSummary,
    reasonOverride?: string,
  ): Promise<void> {
    let shouldDispatchRepair = false;
    let repairReason = "";
    let notifyEvent:
      | { type: "pr_quarantined"; prId: string; reason: string; failedChecks: string[]; timestamp: number }
      | { type: "pr_escalated"; prId: string; reason: string; timestamp: number }
      | undefined;

    await withPrLock(this.store, prId, this.writerId, this.config.lockTtlMs, async () => {
      const record = await this.getOrCreateRecord(prId);
      if (record.state !== "TESTING" && record.state !== "BISECTING") {
        return;
      }

      const decision = decideSinglePrFailure(record, ciResult, this.config);
      if (decision.kind === "flaky_retry") {
        this.metrics.recordFlakyRetry([prId]);
        await this.transitionRecord(record, "ENQUEUED", {
          flakyRetryCount: decision.nextFlakyRetryCount,
          activeBatchId: undefined,
          lastFailedChecks: ciResult.failedCheckNames,
        });
        return;
      }

      if (decision.kind === "quarantine_repair") {
        repairReason = reasonOverride ?? "isolated_ci_failure";
        await this.transitionRecord(record, "QUARANTINED", {
          retryCount: decision.nextRetryCount,
          priorityBoost: 0,
          activeBatchId: undefined,
          lastError: repairReason,
          lastFailedChecks: ciResult.failedCheckNames,
        });
        this.metrics.markAutoRepairDispatched(prId);
        summary.quarantinedPrIds.push(prId);
        shouldDispatchRepair = true;
        notifyEvent = {
          type: "pr_quarantined",
          prId,
          reason: repairReason,
          failedChecks: ciResult.failedCheckNames,
          timestamp: this.clock(),
        };
        return;
      }

      const escReason = reasonOverride ? `${decision.reason}:${reasonOverride}` : decision.reason;
      await this.transitionRecord(record, "ESCALATED", {
        retryCount: decision.nextRetryCount,
        priorityBoost: 0,
        activeBatchId: undefined,
        lastError: escReason,
        lastFailedChecks: ciResult.failedCheckNames,
      });
      this.metrics.recordHumanEscalation(prId);
      summary.escalatedPrIds.push(prId);
      notifyEvent = {
        type: "pr_escalated",
        prId,
        reason: escReason,
        timestamp: this.clock(),
      };
    });

    if (shouldDispatchRepair) {
      await this.repair.dispatchRepair(prId, repairReason, ciResult.failedCheckNames);
    }
    if (notifyEvent) {
      await this.notifier.notify(notifyEvent);
    }
  }

  // ---------------------------------------------------------------------------
  // Batch Selection & Launch
  // ---------------------------------------------------------------------------

  private async planNextSelection(): Promise<
    | {
        prIds: string[];
        maxEffectivePriority: number;
        bisectUnitId?: string | undefined;
        bisectMeta?: PersistedBatchBisectMeta | undefined;
        attempt?: number | undefined;
      }
    | null
  > {
    while (this.bisectionQueue.length > 0) {
      const front = this.bisectionQueue[0];
      if (!front) {
        this.bisectionQueue.shift();
        continue;
      }
      const validItems: CandidateItem[] = [];
      for (const prId of front.prIds) {
        const rec = await this.store.getState(prId);
        if (!rec || (rec.state !== "BISECTING" && rec.state !== "ENQUEUED")) {
          continue;
        }
        const pr = await this.git.getPullRequest(prId);
        const readiness = evaluateReadiness(pr, this.config);
        if (!readiness.ready) {
          await this.demoteUnreadyCandidate(prId, readiness.reason ?? "unready");
          continue;
        }
        validItems.push({ pr, record: rec });
      }

      if (validItems.length === 0) {
        this.bisectionQueue.shift();
        continue;
      }

      const maxEffectivePriority = Math.max(
        ...validItems.map((i) => i.pr.priority + i.record.priorityBoost),
      );
      const prIds = validItems.map((i) => i.pr.id);
      return {
        prIds,
        maxEffectivePriority,
        bisectUnitId: front.id,
        bisectMeta: {
          parentBatchId: front.parentBatchId,
          parentPrIds: front.parentPrIds,
          parentBaseSha: front.parentBaseSha,
          parentFailedChecks: front.parentFailedChecks,
          leftPrIds: prIds,
          rightUnitId: front.siblingRightUnitId,
        },
        attempt: front.attempt,
      };
    }

    const enqueuedRecords = await this.store.listByState("ENQUEUED");
    if (enqueuedRecords.length === 0) {
      return null;
    }

    const readyCandidates: CandidateItem[] = [];
    for (const rec of enqueuedRecords) {
      const pr = await this.git.getPullRequest(rec.prId);
      const readiness = evaluateReadiness(pr, this.config);
      if (!readiness.ready) {
        await this.demoteUnreadyCandidate(rec.prId, readiness.reason ?? "unready");
        continue;
      }
      readyCandidates.push({ pr, record: rec });
    }

    if (readyCandidates.length < this.config.minBatchSize) {
      return null;
    }

    const sorted = sortCandidates(readyCandidates);
    const prIds = selectNextBatch(sorted, this.config.maxBatchSize);
    const selectedSet = new Set(prIds);
    const maxEffectivePriority = Math.max(
      ...sorted
        .filter((i) => selectedSet.has(i.pr.id))
        .map((i) => i.pr.priority + i.record.priorityBoost),
    );

    return {
      prIds,
      maxEffectivePriority,
    };
  }

  private async launchBatch(
    initialPrIds: string[],
    baseSha: string,
    bisectMeta: PersistedBatchBisectMeta | undefined,
    attempt: number,
    summary: TickSummary,
  ): Promise<void> {
    const candidateIds = [...initialPrIds];

    while (candidateIds.length > 0) {
      const outcome = await this.git.createIntegrationBranch(baseSha, candidateIds);
      if (!outcome.ok) {
        const badIdx = candidateIds.indexOf(outcome.conflictPrId);
        if (badIdx !== -1) {
          candidateIds.splice(badIdx, 1);
        } else {
          candidateIds.pop();
        }
        await this.demoteUnreadyCandidate(outcome.conflictPrId, outcome.reason || "merge_conflict");
        continue;
      }

      const batchId = `batch-${String(++this.batchSeq)}`;
      const now = this.clock();
      const batch: Batch = {
        id: batchId,
        targetBranch: this.config.targetBranch,
        baseSha,
        prIds: [...candidateIds],
        integrationBranch: outcome.branch,
        combinedTreeSha: outcome.combinedTreeSha,
        envFingerprint: this.envFingerprint,
        status: "PENDING",
        attempt,
        createdAt: now,
      };

      await this.store.saveBatch(batch);
      this.metrics.recordBatchCreated();

      for (const prId of candidateIds) {
        await withPrLock(this.store, prId, this.writerId, this.config.lockTtlMs, async () => {
          const rec = await this.getOrCreateRecord(prId);
          if (rec.state === "ENQUEUED" || rec.state === "BISECTING") {
            await this.transitionRecord(rec, "BATCHED", { activeBatchId: batchId });
          }
        });
      }

      await this.notifier.notify({
        type: "batch_created",
        batchId,
        prIds: [...candidateIds],
        timestamp: now,
      });

      // Step E: Identical-tree SHA cache lookup
      const cacheKey = buildTreeCacheKey(
        this.config.targetBranch,
        outcome.combinedTreeSha,
        this.envFingerprint,
      );
      const cached = await lookupTreeCache(this.store, cacheKey, now, this.config.treeCacheTtlMs);

      if (cached) {
        this.metrics.recordCacheHit(cached.durationMs);
        await this.notifier.notify({
          type: "ci_cache_hit",
          batchId,
          cacheKey,
          savedMs: cached.durationMs,
          timestamp: now,
        });
        await this.commitPassingBatch(batch, summary);
        await this.safeDeleteBranch(outcome.branch);
        summary.cacheHitBatchId = batchId;

        if (bisectMeta?.rightUnitId !== undefined && candidateIds.length === bisectMeta.leftPrIds.length) {
          await this.tryInferRightSiblingCulprit(bisectMeta, batch.baseSha, summary);
        }
        return;
      }

      // Cache miss -> trigger batch CI
      this.metrics.recordCacheMiss();
      const { runId } = await this.ci.triggerBatchCi(batch, this.envFingerprint);
      const testingBatch: Batch = {
        ...batch,
        status: "TESTING",
        ciRunId: runId,
      };
      await this.store.saveBatch(testingBatch);

      if (bisectMeta && candidateIds.length === bisectMeta.leftPrIds.length) {
        this.batchToBisectMeta.set(batchId, bisectMeta);
      }

      for (const prId of candidateIds) {
        await withPrLock(this.store, prId, this.writerId, this.config.lockTtlMs, async () => {
          const rec = await this.getOrCreateRecord(prId);
          if (rec.state === "BATCHED") {
            await this.transitionRecord(rec, "TESTING", { activeBatchId: batchId });
          }
        });
      }

      summary.startedBatchId = batchId;
      return;
    }
  }

  private async commitPassingBatch(batch: Batch, summary: TickSummary): Promise<void> {
    this.metrics.recordBatchSucceeded();

    if (this.config.mergeMode === "standalone") {
      // Note: git.mergeBatch runs BEFORE safeDeleteBranch so fast_forward_train can read batch.integrationBranch!
      await this.git.mergeBatch(this.config.targetBranch, batch);
      await this.store.saveBatch({ ...batch, status: "MERGED" });

      for (const prId of batch.prIds) {
        await withPrLock(this.store, prId, this.writerId, this.config.lockTtlMs, async () => {
          const rec = await this.getOrCreateRecord(prId);
          await this.transitionRecord(rec, "MERGED", {
            activeBatchId: undefined,
            priorityBoost: 0,
            lastError: undefined,
          });
        });
        summary.mergedPrIds.push(prId);
        await this.notifier.notify({
          type: "pr_merged",
          prId,
          mode: "standalone",
          timestamp: this.clock(),
        });
      }
      this.metrics.recordMerged(batch.prIds);
      return;
    }

    await this.git.enqueueNativeMergeQueue(batch.prIds);
    await this.store.saveBatch({ ...batch, status: "PASSED" });

    for (const prId of batch.prIds) {
      await withPrLock(this.store, prId, this.writerId, this.config.lockTtlMs, async () => {
        const rec = await this.getOrCreateRecord(prId);
        await this.transitionRecord(rec, "MERGING_NATIVE", {
          activeBatchId: undefined,
          priorityBoost: 0,
          lastError: undefined,
        });
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Cancellation & State Helpers
  // ---------------------------------------------------------------------------

  private async supersedeOrCancelBatch(
    batch: Batch,
    reason: string,
    countAsStaleCancel: boolean,
    alreadyMovedPrId?: string,
  ): Promise<void> {
    this.batchToBisectMeta.delete(batch.id);
    if (batch.ciRunId) {
      try {
        await this.ci.cancelRun(batch.ciRunId);
      } catch {
        // Non-fatal: CI run may have raced to completion just before cancellation
      }
    }
    if (countAsStaleCancel) {
      this.metrics.recordStaleRunCancelled();
    }

    await this.safeDeleteBranch(batch.integrationBranch);
    await this.store.saveBatch({
      ...batch,
      status: countAsStaleCancel ? "SUPERSEDED" : "CANCELLED",
    });

    for (const prId of batch.prIds) {
      if (prId === alreadyMovedPrId) {
        continue;
      }
      await withPrLock(this.store, prId, this.writerId, this.config.lockTtlMs, async () => {
        const rec = await this.getOrCreateRecord(prId);
        if (rec.state === "TESTING" || rec.state === "BATCHED") {
          await this.transitionRecord(rec, "ENQUEUED", { activeBatchId: undefined });
        }
      });
    }

    await this.notifier.notify({
      type: "batch_cancelled",
      batchId: batch.id,
      reason,
      timestamp: this.clock(),
    });
  }

  private async demoteUnreadyCandidate(prId: string, reason: string): Promise<void> {
    await withPrLock(this.store, prId, this.writerId, this.config.lockTtlMs, async () => {
      const rec = await this.getOrCreateRecord(prId);
      if (rec.state === "BISECTING") {
        await this.transitionRecord(rec, "ENQUEUED", { priorityBoost: 0 });
        const refreshed = await this.getOrCreateRecord(prId);
        await this.transitionRecord(refreshed, "WAITING", {
          activeBatchId: undefined,
          lastError: reason,
        });
      } else if (rec.state === "ENQUEUED" || rec.state === "BATCHED" || rec.state === "TESTING") {
        await this.transitionRecord(rec, "WAITING", {
          activeBatchId: undefined,
          priorityBoost: 0,
          lastError: reason,
        });
      }
    });
  }

  private async computeBatchMaxPriority(prIds: readonly string[]): Promise<number> {
    let maxPrio = Number.NEGATIVE_INFINITY;
    for (const prId of prIds) {
      const [pr, rec] = await Promise.all([
        this.git.getPullRequest(prId),
        this.getOrCreateRecord(prId),
      ]);
      const eff = pr.priority + rec.priorityBoost;
      if (eff > maxPrio) {
        maxPrio = eff;
      }
    }
    return maxPrio === Number.NEGATIVE_INFINITY ? 0 : maxPrio;
  }

  private removeBisectUnit(unitId: string): void {
    const idx = this.bisectionQueue.findIndex((u) => u.id === unitId);
    if (idx !== -1) {
      this.bisectionQueue.splice(idx, 1);
    }
  }

  private purgePrFromBisectionUnits(prId: string): void {
    for (let i = this.bisectionQueue.length - 1; i >= 0; i -= 1) {
      const unit = this.bisectionQueue[i];
      if (!unit) {
        continue;
      }
      const nextIds = unit.prIds.filter((id) => id !== prId);
      if (nextIds.length === 0) {
        this.bisectionQueue.splice(i, 1);
      } else if (nextIds.length !== unit.prIds.length) {
        unit.prIds = nextIds;
        unit.siblingRightUnitId = undefined;
      }
    }
  }

  private async safeDeleteBranch(branch: string): Promise<void> {
    try {
      await this.git.deleteBranch(branch);
    } catch {
      // Ephemeral branch cleanup failure is non-fatal
    }
  }

  private async getOrCreateRecord(prId: string, headSha?: string): Promise<PrStateRecord> {
    const existing = await this.store.getState(prId);
    if (existing) {
      return existing;
    }
    const created: PrStateRecord = {
      prId,
      state: "WAITING",
      priorityBoost: 0,
      retryCount: 0,
      flakyRetryCount: 0,
      lastFailedChecks: [],
      ...(headSha !== undefined ? { lastKnownHeadSha: headSha } : {}),
      updatedAt: this.clock(),
    };
    await this.store.saveState(created);
    return created;
  }

  private async transitionRecord(
    record: PrStateRecord,
    nextState: PrLifecycleState,
    patch: Partial<PrStateRecord> = {},
  ): Promise<PrStateRecord> {
    assertTransition(record.prId, record.state, nextState);
    const updated: PrStateRecord = {
      ...record,
      ...patch,
      state: nextState,
      updatedAt: this.clock(),
    };
    await this.store.saveState(updated);
    return updated;
  }
}

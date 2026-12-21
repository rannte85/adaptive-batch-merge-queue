import { createHash } from "node:crypto";
import { InMemoryLockManager } from "../lock.js";
import type {
  Batch,
  CiResult,
  EngineRuntimeSnapshot,
  PrLifecycleState,
  PrStateRecord,
  PullRequest,
  QueueEvent,
  TreeCacheEntry,
} from "../types.js";
import type {
  CiProvider,
  GitProvider,
  IntegrationBranchOutcome,
  Notifier,
  RepairDispatcher,
  StateStore,
} from "./interfaces.js";

export class ControllableClock {
  private currentMs: number;

  constructor(initialMs = 1_700_000_000_000) {
    this.currentMs = initialMs;
  }

  public now = (): number => this.currentMs;

  public advance(deltaMs: number): number {
    this.currentMs += deltaMs;
    return this.currentMs;
  }

  public set(epochMs: number): void {
    this.currentMs = epochMs;
  }
}

export class InMemoryGitProvider implements GitProvider {
  private readonly prs = new Map<string, PullRequest>();
  private readonly baseShas = new Map<string, string>();
  private readonly integrationConflicts = new Set<string>();
  private readonly treeOverrides = new Map<string, string>();
  private branchSeq = 0;

  public readonly activeBranches = new Set<string>();
  public readonly deletedBranches: string[] = [];
  public readonly mergedBatches: Batch[] = [];
  public readonly nativeMergeQueueEnqueued: string[][] = [];

  constructor(initialBaseBranch = "main", initialBaseSha = "base-sha-0001") {
    this.baseShas.set(initialBaseBranch, initialBaseSha);
  }

  public upsertPullRequest(pr: PullRequest): void {
    this.prs.set(pr.id, { ...pr });
  }

  public updatePullRequest(id: string, patch: Partial<PullRequest>): PullRequest {
    const existing = this.prs.get(id);
    if (!existing) {
      throw new Error(`Unknown PullRequest: ${id}`);
    }
    const updated: PullRequest = { ...existing, ...patch };
    this.prs.set(id, updated);
    return { ...updated };
  }

  public setTargetBaseSha(targetBranch: string, baseSha: string): void {
    this.baseShas.set(targetBranch, baseSha);
  }

  public setIntegrationConflict(prId: string, hasConflict = true): void {
    if (hasConflict) {
      this.integrationConflicts.add(prId);
    } else {
      this.integrationConflicts.delete(prId);
    }
  }

  public setCombinedTreeOverride(baseSha: string, prIds: readonly string[], treeSha: string): void {
    this.treeOverrides.set(`${baseSha}:${prIds.join(",")}`, treeSha);
  }

  public async getPullRequest(id: string): Promise<PullRequest> {
    const pr = this.prs.get(id);
    if (!pr) {
      throw new Error(`PullRequest not found: ${id}`);
    }
    return { ...pr };
  }

  public async getTargetBaseSha(targetBranch: string): Promise<string> {
    return this.baseShas.get(targetBranch) ?? "base-sha-default";
  }

  public async createIntegrationBranch(
    baseSha: string,
    prIds: string[],
  ): Promise<IntegrationBranchOutcome> {
    for (const prId of prIds) {
      const pr = await this.getPullRequest(prId);
      if (pr.hasMergeConflict || this.integrationConflicts.has(prId)) {
        return {
          ok: false,
          conflictPrId: prId,
          reason: "merge_conflict_on_integration",
        };
      }
    }

    this.branchSeq += 1;
    const branch = `mq/tmp-batch-${String(this.branchSeq)}`;
    this.activeBranches.add(branch);

    const overrideKey = `${baseSha}:${prIds.join(",")}`;
    const overridden = this.treeOverrides.get(overrideKey);
    if (overridden !== undefined) {
      return { ok: true, branch, combinedTreeSha: overridden, headSha: `head-${overridden.slice(0, 12)}` };
    }

    const treeParts: string[] = [baseSha];
    for (const prId of prIds) {
      const pr = await this.getPullRequest(prId);
      treeParts.push(pr.treeSha);
    }
    const combinedTreeSha = createHash("sha256")
      .update(treeParts.join("+"), "utf8")
      .digest("hex")
      .slice(0, 40);

    return { ok: true, branch, combinedTreeSha, headSha: `head-${combinedTreeSha.slice(0, 12)}` };
  }

  public async mergeBatch(targetBranch: string, batch: Batch): Promise<void> {
    this.mergedBatches.push({ ...batch, prIds: [...batch.prIds] });
    const nextBase = createHash("sha256")
      .update(`${batch.baseSha}->${batch.combinedTreeSha}`, "utf8")
      .digest("hex")
      .slice(0, 16);
    this.baseShas.set(targetBranch, `base-${nextBase}`);
  }

  public async enqueueNativeMergeQueue(prIds: string[]): Promise<void> {
    this.nativeMergeQueueEnqueued.push([...prIds]);
  }

  public async deleteBranch(branch: string): Promise<void> {
    this.activeBranches.delete(branch);
    this.deletedBranches.push(branch);
  }
}

export type BatchCiEvaluator = (batch: Batch, runId: string) => Omit<CiResult, "runId">;

export class InMemoryCiProvider implements CiProvider {
  private runSeq = 0;
  private readonly results = new Map<string, CiResult>();
  private readonly batchesByRun = new Map<string, Batch>();
  private evaluator: BatchCiEvaluator | undefined;
  private throwOnCancelCompleted = false;

  public readonly triggeredRuns: Array<{ runId: string; batchId: string; prIds: string[]; envFingerprint: string }> = [];
  public readonly cancelledRunIds: string[] = [];

  constructor(evaluator?: BatchCiEvaluator) {
    this.evaluator = evaluator;
  }

  public setEvaluator(evaluator: BatchCiEvaluator): void {
    this.evaluator = evaluator;
  }

  public setThrowOnCancelCompleted(enabled: boolean): void {
    this.throwOnCancelCompleted = enabled;
  }

  public completeRun(runId: string, outcome: Omit<CiResult, "runId">): void {
    this.results.set(runId, {
      runId,
      status: outcome.status,
      failedCheckNames: [...outcome.failedCheckNames],
      durationMs: outcome.durationMs,
    });
  }

  public async triggerBatchCi(batch: Batch, envFingerprint: string): Promise<{ runId: string }> {
    this.runSeq += 1;
    const runId = `ci-run-${String(this.runSeq)}`;
    const snapshot: Batch = { ...batch, prIds: [...batch.prIds] };
    this.batchesByRun.set(runId, snapshot);
    this.triggeredRuns.push({
      runId,
      batchId: batch.id,
      prIds: [...batch.prIds],
      envFingerprint,
    });

    if (this.evaluator) {
      const evaluated = this.evaluator(snapshot, runId);
      this.completeRun(runId, evaluated);
    }

    return { runId };
  }

  public async getRunStatus(runId: string): Promise<CiResult> {
    const existing = this.results.get(runId);
    if (!existing) {
      throw new Error(`CI result for ${runId} is not ready or runId does not exist`);
    }
    return {
      ...existing,
      failedCheckNames: [...existing.failedCheckNames],
    };
  }

  public async cancelRun(runId: string): Promise<void> {
    const existing = this.results.get(runId);
    if (existing && (existing.status === "passed" || existing.status === "failed") && this.throwOnCancelCompleted) {
      throw new Error(`CI run ${runId} already completed and cannot be cancelled`);
    }
    this.cancelledRunIds.push(runId);
    this.results.set(runId, {
      runId,
      status: "cancelled",
      failedCheckNames: [],
      durationMs: existing?.durationMs ?? 0,
    });
  }

  public getBatchForRun(runId: string): Batch | undefined {
    return this.batchesByRun.get(runId);
  }
}

export class InMemoryStateStore implements StateStore {
  private readonly states = new Map<string, PrStateRecord>();
  private readonly batches = new Map<string, Batch>();
  private readonly treeCache = new Map<string, TreeCacheEntry>();
  private readonly lockManager = new InMemoryLockManager();
  private runtimeSnapshot: EngineRuntimeSnapshot | null = null;
  private readonly clock: () => number;

  constructor(clock: () => number = Date.now) {
    this.clock = clock;
  }

  public async getState(prId: string): Promise<PrStateRecord | null> {
    const rec = this.states.get(prId);
    return rec
      ? { ...rec, lastFailedChecks: [...rec.lastFailedChecks] }
      : null;
  }

  public async saveState(record: PrStateRecord): Promise<void> {
    this.states.set(record.prId, {
      ...record,
      lastFailedChecks: [...record.lastFailedChecks],
    });
  }

  public async listByState(state: PrLifecycleState): Promise<PrStateRecord[]> {
    const out: PrStateRecord[] = [];
    for (const rec of this.states.values()) {
      if (rec.state === state) {
        out.push({ ...rec, lastFailedChecks: [...rec.lastFailedChecks] });
      }
    }
    return out;
  }

  public async saveBatch(batch: Batch): Promise<void> {
    this.batches.set(batch.id, {
      ...batch,
      prIds: [...batch.prIds],
    });
  }

  public async getBatch(batchId: string): Promise<Batch | null> {
    const b = this.batches.get(batchId);
    return b ? { ...b, prIds: [...b.prIds] } : null;
  }

  public async listActiveBatches(targetBranch: string): Promise<Batch[]> {
    const out: Batch[] = [];
    for (const b of this.batches.values()) {
      if (b.targetBranch === targetBranch && (b.status === "PENDING" || b.status === "TESTING")) {
        out.push({ ...b, prIds: [...b.prIds] });
      }
    }
    return out;
  }

  public async getCachedTreeResult(cacheKey: string): Promise<TreeCacheEntry | null> {
    const entry = this.treeCache.get(cacheKey);
    return entry ? { ...entry } : null;
  }

  public async setCachedTreeResult(cacheKey: string, entry: TreeCacheEntry): Promise<void> {
    this.treeCache.set(cacheKey, { ...entry });
  }

  public async acquireLock(prId: string, owner: string, ttlMs: number): Promise<boolean> {
    return this.lockManager.acquire(prId, owner, this.clock(), ttlMs);
  }

  public async releaseLock(prId: string, owner: string): Promise<void> {
    this.lockManager.release(prId, owner);
  }

  public async getRuntimeSnapshot(): Promise<EngineRuntimeSnapshot | null> {
    return this.runtimeSnapshot
      ? (JSON.parse(JSON.stringify(this.runtimeSnapshot)) as EngineRuntimeSnapshot)
      : null;
  }

  public async saveRuntimeSnapshot(snapshot: EngineRuntimeSnapshot): Promise<void> {
    this.runtimeSnapshot = JSON.parse(JSON.stringify(snapshot)) as EngineRuntimeSnapshot;
  }
}

export interface DispatchedRepairRecord {
  prId: string;
  reason: string;
  failedChecks: string[];
}

export class InMemoryRepairDispatcher implements RepairDispatcher {
  public readonly dispatches: DispatchedRepairRecord[] = [];

  public async dispatchRepair(prId: string, reason: string, failedChecks: string[]): Promise<void> {
    this.dispatches.push({
      prId,
      reason,
      failedChecks: [...failedChecks],
    });
  }
}

export class InMemoryNotifier implements Notifier {
  public readonly events: QueueEvent[] = [];

  public async notify(event: QueueEvent): Promise<void> {
    this.events.push(event);
  }
}

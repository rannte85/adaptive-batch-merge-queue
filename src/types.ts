export type PrLifecycleState =
  | "WAITING"
  | "ENQUEUED"
  | "BATCHED"
  | "TESTING"
  | "BISECTING"
  | "QUARANTINED"
  | "ESCALATED"
  | "MERGING_NATIVE"
  | "MERGED";

export type BatchStatus =
  | "PENDING"
  | "TESTING"
  | "PASSED"
  | "FAILED"
  | "CANCELLED"
  | "SUPERSEDED"
  | "MERGED";

export type CiStatus = "passed" | "failed" | "cancelled" | "flaky";

export type StandaloneMergeStrategy = "squash_with_check_mirror" | "fast_forward_train";

export interface QueueConfig {
  targetBranch: string;
  maxBatchSize: number;
  minBatchSize: number;
  mergeMode: "standalone" | "hybrid";
  approvalPolicy: "standard" | "human_only" | "checks_only";
  maxRetriesPerPr: number;
  flakyRetryLimit: number;
  treeCacheTtlMs: number;
  lockTtlMs: number;
  cancelStaleBatches: boolean;
  inferSingleCulpritWhenSiblingPasses: boolean;
  requiredCheckNames: string[];
  entryRequiredChecks?: string[] | undefined;
  batchRequiredChecks?: string[] | undefined;
  manualWorkflowJobNames: string[];
}

export const DEFAULT_QUEUE_CONFIG: QueueConfig = {
  targetBranch: "main",
  maxBatchSize: 6,
  minBatchSize: 1,
  mergeMode: "standalone",
  approvalPolicy: "standard",
  maxRetriesPerPr: 2,
  flakyRetryLimit: 1,
  treeCacheTtlMs: 86_400_000,
  lockTtlMs: 600_000,
  cancelStaleBatches: true,
  inferSingleCulpritWhenSiblingPasses: true,
  requiredCheckNames: ["ci/merge-group-verify"],
  manualWorkflowJobNames: [],
};

export function createQueueConfig(overrides: Partial<QueueConfig> = {}): QueueConfig {
  const cfg: QueueConfig = {
    ...DEFAULT_QUEUE_CONFIG,
    ...overrides,
    requiredCheckNames: [...(overrides.requiredCheckNames ?? DEFAULT_QUEUE_CONFIG.requiredCheckNames)],
    ...(overrides.entryRequiredChecks !== undefined
      ? { entryRequiredChecks: [...overrides.entryRequiredChecks] }
      : {}),
    ...(overrides.batchRequiredChecks !== undefined
      ? { batchRequiredChecks: [...overrides.batchRequiredChecks] }
      : {}),
    manualWorkflowJobNames: [...(overrides.manualWorkflowJobNames ?? DEFAULT_QUEUE_CONFIG.manualWorkflowJobNames)],
  };
  if (!Number.isInteger(cfg.maxBatchSize) || cfg.maxBatchSize < 1) {
    throw new RangeError(`maxBatchSize must be an integer >= 1 (received ${String(cfg.maxBatchSize)})`);
  }
  if (!Number.isInteger(cfg.minBatchSize) || cfg.minBatchSize < 1 || cfg.minBatchSize > cfg.maxBatchSize) {
    throw new RangeError(
      `minBatchSize must be an integer between 1 and maxBatchSize (${String(cfg.maxBatchSize)})`,
    );
  }
  if (cfg.maxRetriesPerPr < 0) {
    throw new RangeError(`maxRetriesPerPr must be >= 0 (received ${String(cfg.maxRetriesPerPr)})`);
  }
  if (cfg.flakyRetryLimit < 0) {
    throw new RangeError(`flakyRetryLimit must be >= 0 (received ${String(cfg.flakyRetryLimit)})`);
  }
  return cfg;
}

/**
 * Resolves the status checks required on an individual PR before it can enter the merge queue.
 * - If `config.entryRequiredChecks` is explicitly set (including `[]` to skip per-PR heavy CI), returns it.
 * - Otherwise falls back to `config.requiredCheckNames` for backward compatibility.
 */
export function resolveEntryRequiredChecks(
  config: Pick<QueueConfig, "requiredCheckNames" | "entryRequiredChecks">,
): string[] {
  return config.entryRequiredChecks !== undefined
    ? [...config.entryRequiredChecks]
    : [...config.requiredCheckNames];
}

/**
 * Resolves the status checks required for a speculative integration batch (`mq/tmp-batch-*`) to pass.
 * - If `config.batchRequiredChecks` is explicitly set, returns it.
 * - Otherwise falls back to `config.requiredCheckNames` for backward compatibility.
 */
export function resolveBatchRequiredChecks(
  config: Pick<QueueConfig, "requiredCheckNames" | "batchRequiredChecks">,
): string[] {
  return config.batchRequiredChecks !== undefined
    ? [...config.batchRequiredChecks]
    : [...config.requiredCheckNames];
}

export interface PullRequest {
  id: string;
  number: number;
  headBranch: string;
  headSha: string;
  treeSha: string;
  baseSha: string;
  priority: number;
  hasMergeConflict: boolean;
  requiredChecksPassed: boolean;
  humanApproved: boolean;
  botApproved: boolean;
  updatedAt: string;
}

export interface PrStateRecord {
  prId: string;
  state: PrLifecycleState;
  priorityBoost: number;
  retryCount: number;
  flakyRetryCount: number;
  activeBatchId?: string | undefined;
  lastError?: string | undefined;
  lastFailedChecks: string[];
  lastKnownHeadSha?: string | undefined;
  updatedAt: number;
}

export interface Batch {
  id: string;
  targetBranch: string;
  baseSha: string;
  prIds: string[];
  integrationBranch: string;
  combinedTreeSha: string;
  envFingerprint: string;
  status: BatchStatus;
  ciRunId?: string | undefined;
  attempt: number;
  siblingBatchId?: string | undefined;
  supersededBy?: string | undefined;
  createdAt: number;
}

export interface CiResult {
  runId: string;
  status: CiStatus;
  failedCheckNames: string[];
  durationMs: number;
}

export interface TreeCacheEntry {
  cacheKey: string;
  targetBranch: string;
  treeSha: string;
  envFingerprint: string;
  status: "passed";
  durationMs: number;
  sourceRunId: string;
  cachedAt: number;
}

export interface LockRecord {
  prId: string;
  owner: string;
  expiresAt: number;
}

export interface PersistedBisectionUnit {
  id: string;
  prIds: string[];
  parentBatchId: string;
  parentPrIds: string[];
  parentBaseSha: string;
  parentFailedChecks: string[];
  siblingRightUnitId?: string | undefined;
  attempt?: number | undefined;
}

export interface PersistedBatchBisectMeta {
  parentBatchId: string;
  parentPrIds: string[];
  parentBaseSha: string;
  parentFailedChecks: string[];
  leftPrIds: string[];
  rightUnitId?: string | undefined;
}

export interface EngineRuntimeSnapshot {
  batchSeq: number;
  bisectUnitSeq: number;
  bisectionQueue: PersistedBisectionUnit[];
  batchToBisectMeta: Record<string, PersistedBatchBisectMeta>;
  metrics: QueueMetrics;
  autoRecoveryCandidates: string[];
  humanEscalatedHistory: string[];
}

export type IncomingEvent =
  | { type: "ci_pass"; prId: string; headSha: string; treeSha: string }
  | { type: "review_approved"; prId: string; isHuman: boolean }
  | { type: "review_revoked"; prId: string; isHuman: boolean }
  | { type: "pr_updated"; prId: string; headSha: string; treeSha: string }
  | { type: "base_updated"; targetBranch: string; newBaseSha: string }
  | { type: "manual_enqueue"; prId: string };

export type QueueEvent =
  | { type: "pr_enqueued"; prId: string; timestamp: number }
  | { type: "batch_created"; batchId: string; prIds: string[]; timestamp: number }
  | { type: "ci_cache_hit"; batchId: string; cacheKey: string; savedMs: number; timestamp: number }
  | { type: "batch_cancelled"; batchId: string; reason: string; timestamp: number }
  | { type: "batch_bisected"; parentBatchId: string; leftPrIds: string[]; rightPrIds: string[]; timestamp: number }
  | { type: "pr_quarantined"; prId: string; reason: string; failedChecks: string[]; timestamp: number }
  | { type: "pr_escalated"; prId: string; reason: string; timestamp: number }
  | { type: "pr_merged"; prId: string; mode: "standalone" | "hybrid"; timestamp: number };

export interface QueueMetrics {
  enqueuedTotal: number;
  mergedTotal: number;
  batchesCreated: number;
  batchesSucceeded: number;
  bisectionsTriggered: number;
  ciCacheHits: number;
  ciCacheMisses: number;
  estimatedCiMsSaved: number;
  staleRunsCancelled: number;
  flakyRetries: number;
  autoRecoveredCount: number;
  humanInterventionCount: number;
}

export interface TickSummary {
  polledBatchIds: string[];
  mergedPrIds: string[];
  quarantinedPrIds: string[];
  escalatedPrIds: string[];
  startedBatchId?: string | undefined;
  cacheHitBatchId?: string | undefined;
}

export interface RepairHandoffPayload {
  schemaVersion: "1.0";
  prId: string;
  prNumber: number;
  headBranch: string;
  baseSha: string;
  failedCheckNames: string[];
  bisectionParentBatchId?: string | undefined;
  attempt: number;
  maxRetries: number;
  instructionSummary: string;
}

export class InvalidTransitionError extends Error {
  constructor(
    public readonly prId: string,
    public readonly from: PrLifecycleState,
    public readonly to: PrLifecycleState,
  ) {
    super(`Invalid state transition for PR ${prId}: ${from} -> ${to}`);
    this.name = "InvalidTransitionError";
  }
}

export class CheckNameCollisionError extends Error {
  constructor(public readonly collisions: string[]) {
    super(`Required check names collide with manual workflow job names: ${collisions.join(", ")}`);
    this.name = "CheckNameCollisionError";
  }
}

export class LockUnavailableError extends Error {
  constructor(
    public readonly prId: string,
    public readonly attemptedOwner: string,
  ) {
    super(`Could not acquire writer lock for PR ${prId} (owner=${attemptedOwner})`);
    this.name = "LockUnavailableError";
  }
}

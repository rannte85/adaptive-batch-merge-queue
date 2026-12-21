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

export type IntegrationBranchOutcome =
  | { ok: true; branch: string; combinedTreeSha: string; headSha?: string | undefined }
  | { ok: false; conflictPrId: string; reason: string };

export interface GitProvider {
  getPullRequest(id: string): Promise<PullRequest>;
  getTargetBaseSha(targetBranch: string): Promise<string>;
  createIntegrationBranch(baseSha: string, prIds: string[]): Promise<IntegrationBranchOutcome>;
  mergeBatch(targetBranch: string, batch: Batch): Promise<void>;
  enqueueNativeMergeQueue(prIds: string[]): Promise<void>;
  deleteBranch(branch: string): Promise<void>;
}

export interface CiProvider {
  triggerBatchCi(batch: Batch, envFingerprint: string): Promise<{ runId: string }>;
  getRunStatus(runId: string): Promise<CiResult>;
  cancelRun(runId: string): Promise<void>;
}

export interface StateStore {
  getState(prId: string): Promise<PrStateRecord | null>;
  saveState(record: PrStateRecord): Promise<void>;
  listByState(state: PrLifecycleState): Promise<PrStateRecord[]>;
  saveBatch(batch: Batch): Promise<void>;
  getBatch(batchId: string): Promise<Batch | null>;
  listActiveBatches(targetBranch: string): Promise<Batch[]>;
  getCachedTreeResult(cacheKey: string): Promise<TreeCacheEntry | null>;
  setCachedTreeResult(cacheKey: string, entry: TreeCacheEntry): Promise<void>;
  acquireLock(prId: string, owner: string, ttlMs: number): Promise<boolean>;
  releaseLock(prId: string, owner: string): Promise<void>;
  getRuntimeSnapshot?(): Promise<EngineRuntimeSnapshot | null>;
  saveRuntimeSnapshot?(snapshot: EngineRuntimeSnapshot): Promise<void>;
}

export interface RepairDispatcher {
  dispatchRepair(prId: string, reason: string, failedChecks: string[]): Promise<void>;
}

export interface Notifier {
  notify(event: QueueEvent): Promise<void>;
}

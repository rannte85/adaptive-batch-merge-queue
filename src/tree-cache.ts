import { createHash } from "node:crypto";
import type { StateStore } from "./adapters/interfaces.js";
import type { TreeCacheEntry } from "./types.js";

export function buildTreeCacheKey(
  targetBranch: string,
  treeSha: string,
  envFingerprint: string,
): string {
  const canonical = `${targetBranch.trim()}\n${treeSha.trim().toLowerCase()}\n${envFingerprint.trim()}`;
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export async function lookupTreeCache(
  store: Pick<StateStore, "getCachedTreeResult">,
  cacheKey: string,
  nowMs: number,
  ttlMs: number,
): Promise<TreeCacheEntry | null> {
  if (ttlMs <= 0) {
    return null;
  }
  const entry = await store.getCachedTreeResult(cacheKey);
  if (!entry) {
    return null;
  }
  if (entry.status !== "passed") {
    return null;
  }
  if (nowMs - entry.cachedAt > ttlMs) {
    return null;
  }
  return entry;
}

export interface RecordTreePassParams {
  targetBranch: string;
  treeSha: string;
  envFingerprint: string;
  durationMs: number;
  sourceRunId: string;
  cachedAt: number;
}

export async function recordTreePass(
  store: Pick<StateStore, "setCachedTreeResult">,
  params: RecordTreePassParams,
): Promise<TreeCacheEntry> {
  const cacheKey = buildTreeCacheKey(params.targetBranch, params.treeSha, params.envFingerprint);
  const entry: TreeCacheEntry = {
    cacheKey,
    targetBranch: params.targetBranch.trim(),
    treeSha: params.treeSha.trim().toLowerCase(),
    envFingerprint: params.envFingerprint.trim(),
    status: "passed",
    durationMs: Math.max(0, params.durationMs),
    sourceRunId: params.sourceRunId,
    cachedAt: params.cachedAt,
  };
  await store.setCachedTreeResult(cacheKey, entry);
  return entry;
}

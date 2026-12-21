import { describe, expect, it } from "vitest";
import {
  ControllableClock,
  InMemoryStateStore,
  buildTreeCacheKey,
  lookupTreeCache,
  recordTreePass,
  type TreeCacheEntry,
} from "../src/index.js";

describe("tree-cache", () => {
  it("normalizes targetBranch, treeSha casing, and envFingerprint into a canonical SHA-256 key", () => {
    const k1 = buildTreeCacheKey(" main ", "ABCDEF1234567890", " lock-v1 ");
    const k2 = buildTreeCacheKey("main", "abcdef1234567890", "lock-v1");
    const kDiffEnv = buildTreeCacheKey("main", "abcdef1234567890", "lock-v2");
    const kDiffBranch = buildTreeCacheKey("release", "abcdef1234567890", "lock-v1");

    expect(k1).toBe(k2);
    expect(k1).toHaveLength(64);
    expect(k1).not.toBe(kDiffEnv);
    expect(k1).not.toBe(kDiffBranch);
  });

  it("returns cached passed entry within TTL and expires cleanly after TTL", async () => {
    const clock = new ControllableClock(1_000_000);
    const store = new InMemoryStateStore(clock.now);

    const written = await recordTreePass(store, {
      targetBranch: "main",
      treeSha: "ABCD0011",
      envFingerprint: "env-a",
      durationMs: 195_000,
      sourceRunId: "run-7",
      cachedAt: clock.now(),
    });

    const hit = await lookupTreeCache(store, written.cacheKey, 1_000_000 + 60_000, 86_400_000);
    expect(hit).not.toBeNull();
    expect(hit?.durationMs).toBe(195_000);
    expect(hit?.sourceRunId).toBe("run-7");

    const expired = await lookupTreeCache(store, written.cacheKey, 1_000_000 + 86_400_001, 86_400_000);
    expect(expired).toBeNull();
  });

  it("rejects non-passed entries even if injected into underlying storage", async () => {
    const store = new InMemoryStateStore();
    const key = buildTreeCacheKey("main", "deadbeef", "env-1");
    const corrupted = {
      cacheKey: key,
      targetBranch: "main",
      treeSha: "deadbeef",
      envFingerprint: "env-1",
      status: "failed",
      durationMs: 1000,
      sourceRunId: "run-bad",
      cachedAt: 5000,
    } as unknown as TreeCacheEntry;

    await store.setCachedTreeResult(key, corrupted);
    const res = await lookupTreeCache(store, key, 5500, 60_000);
    expect(res).toBeNull();
  });
});

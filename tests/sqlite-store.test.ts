import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ControllableClock,
  InMemoryCiProvider,
  InMemoryGitProvider,
  InMemoryNotifier,
  InMemoryRepairDispatcher,
  QueueEngine,
  SqliteStateStore,
  createQueueConfig,
  type PullRequest,
} from "../src/index.js";

function makePr(num: number, overrides: Partial<PullRequest> = {}): PullRequest {
  const padded = String(num).padStart(2, "0");
  return {
    id: `pr-${padded}`,
    number: num,
    headBranch: `feat/sql-${padded}`,
    headSha: `sha-${padded}-v1`,
    treeSha: `tree-${padded}-v1`,
    baseSha: "base-sql-1",
    priority: 0,
    hasMergeConflict: false,
    requiredChecksPassed: true,
    humanApproved: true,
    botApproved: false,
    updatedAt: `2026-01-01T00:${padded}:00.000Z`,
    ...overrides,
  };
}

describe("SqliteStateStore & Engine Persistence", () => {
  it("enforces atomic SQLite PR writer locks with TTL expiry and owner-checked release", async () => {
    const clock = new ControllableClock(1_000_000);
    const store = new SqliteStateStore({ dbPath: ":memory:", clock: clock.now });

    try {
      expect(await store.acquireLock("pr-1", "worker-a", 500)).toBe(true);
      expect(await store.acquireLock("pr-1", "worker-b", 500)).toBe(false);
      // Re-entrant
      expect(await store.acquireLock("pr-1", "worker-a", 500)).toBe(true);

      // Rival release is ignored
      await store.releaseLock("pr-1", "worker-b");
      expect(await store.acquireLock("pr-1", "worker-b", 500)).toBe(false);

      // Advance past TTL -> worker-b steals lock
      clock.advance(501);
      expect(await store.acquireLock("pr-1", "worker-b", 500)).toBe(true);
    } finally {
      store.close();
    }
  });

  it("recovers mid-bisection queue, sibling-pass inference, and metrics across process restarts", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "mq-sqlite-test-"));
    const dbFile = join(tempDir, "queue.sqlite");
    const clock = new ControllableClock(10_000_000);
    const git = new InMemoryGitProvider("main", "base-sql-1");

    // pr-05 is broken; all others pass
    const ci = new InMemoryCiProvider((batch) => ({
      status: batch.prIds.includes("pr-05") ? "failed" : "passed",
      failedCheckNames: batch.prIds.includes("pr-05") ? ["ci/merge-group-verify"] : [],
      durationMs: 120_000,
    }));

    const config = createQueueConfig({
      maxBatchSize: 6,
      inferSingleCulpritWhenSiblingPasses: true,
    });

    try {
      // --- Process Lifecycle #1: Enqueue 6 PRs, fail 6 -> bisect [3,3] -> pass [1,2,3], fail [4,5,6] -> bisect [4,5]+[6] -> start [4,5] ---
      const store1 = new SqliteStateStore({ dbPath: dbFile, clock: clock.now });
      const engine1 = new QueueEngine({
        config,
        envFingerprint: "fp-sqlite",
        git,
        ci,
        store: store1,
        repair: new InMemoryRepairDispatcher(),
        notifier: new InMemoryNotifier(),
        clock: clock.now,
      });

      for (let i = 1; i <= 6; i += 1) {
        const pr = makePr(i);
        git.upsertPullRequest(pr);
        await engine1.onEvent({ type: "manual_enqueue", prId: pr.id });
      }

      await engine1.tick(); // launches [1..6]
      await engine1.tick(); // [1..6] fails -> bisects [1,2,3] & [4,5,6] -> launches [1,2,3]
      await engine1.tick(); // [1,2,3] passes & merges -> launches [4,5,6]
      await engine1.tick(); // [4,5,6] fails -> bisects [4,5] & [6] -> launches [4,5]

      // Simulate process shutdown / crash right while [4,5] is TESTING!
      store1.close();

      // --- Process Lifecycle #2: Re-open SQLite DB in a brand-new QueueEngine instance ---
      const store2 = new SqliteStateStore({ dbPath: dbFile, clock: clock.now });
      const repair2 = new InMemoryRepairDispatcher();
      const engine2 = new QueueEngine({
        config,
        envFingerprint: "fp-sqlite",
        git,
        ci,
        store: store2,
        repair: repair2,
        notifier: new InMemoryNotifier(),
        clock: clock.now,
      });

      await engine2.tick(); // polls [4,5] failure -> bisects [4] & [5] -> launches [4]
      await engine2.tick(); // [4] passes -> sibling-pass inference quarantines [5] with 0 solo runs -> launches [6]
      await engine2.tick(); // [6] passes & merges!

      for (const okId of ["pr-01", "pr-02", "pr-03", "pr-04", "pr-06"]) {
        expect((await store2.getState(okId))?.state).toBe("MERGED");
      }
      expect((await store2.getState("pr-05"))?.state).toBe("QUARANTINED");
      expect(repair2.dispatches).toHaveLength(1);
      expect(repair2.dispatches[0]?.prId).toBe("pr-05");

      // Verify sibling-pass inference worked across the SQLite restart (no solo CI run for pr-05)
      const soloPr05Runs = ci.triggeredRuns.filter(
        (r) => r.prIds.length === 1 && r.prIds[0] === "pr-05",
      );
      expect(soloPr05Runs).toHaveLength(0);
      expect(engine2.getMetrics().mergedTotal).toBe(5);
      expect(engine2.getMetrics().bisectionsTriggered).toBe(3);

      store2.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("pins exact top-level batch composition when retrying a flaky multi-PR batch even if higher-priority PRs arrive", async () => {
    const clock = new ControllableClock(20_000_000);
    const git = new InMemoryGitProvider("main", "base-sql-1");
    const store = new SqliteStateStore({ dbPath: ":memory:", clock: clock.now });

    let flakedOnce = false;
    const ci = new InMemoryCiProvider(() => {
      if (!flakedOnce) {
        flakedOnce = true;
        return { status: "flaky", failedCheckNames: ["ci/e2e"], durationMs: 80_000 };
      }
      return { status: "passed", failedCheckNames: [], durationMs: 80_000 };
    });

    const engine = new QueueEngine({
      config: createQueueConfig({
        maxBatchSize: 3,
        flakyRetryLimit: 1,
        cancelStaleBatches: false,
      }),
      envFingerprint: "fp-pin",
      git,
      ci,
      store,
      repair: new InMemoryRepairDispatcher(),
      notifier: new InMemoryNotifier(),
      clock: clock.now,
    });

    try {
      for (const i of [1, 2, 3]) {
        git.upsertPullRequest(makePr(i));
        await engine.onEvent({ type: "manual_enqueue", prId: `pr-0${String(i)}` });
      }
      await engine.tick(); // starts batch-1: [pr-01, pr-02, pr-03]

      // While batch-1 is running, a new higher-priority pr-04 arrives in ENQUEUED
      git.upsertPullRequest(makePr(4, { priority: 50 }));
      await engine.onEvent({ type: "manual_enqueue", prId: "pr-04" });

      // Next tick resolves batch-1 as flaky and MUST retry the exact pinned [pr-01, pr-02, pr-03] combination!
      await engine.tick();
      expect(ci.triggeredRuns).toHaveLength(2);
      expect(ci.triggeredRuns[0]?.prIds).toEqual(["pr-01", "pr-02", "pr-03"]);
      expect(ci.triggeredRuns[1]?.prIds).toEqual(["pr-01", "pr-02", "pr-03"]);

      await engine.tick(); // finishes retry -> merges [pr-01, pr-02, pr-03], launches [pr-04]
      await engine.tick(); // finishes [pr-04]
      expect(engine.getMetrics().mergedTotal).toBe(4);
      expect(engine.getMetrics().flakyRetries).toBe(1);
    } finally {
      store.close();
    }
  });
});

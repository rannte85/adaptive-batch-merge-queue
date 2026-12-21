import {
  ControllableClock,
  InMemoryCiProvider,
  InMemoryGitProvider,
  InMemoryNotifier,
  InMemoryRepairDispatcher,
  InMemoryStateStore,
  QueueEngine,
  createQueueConfig,
  type PullRequest,
} from "../src/index.js";

function makePr(num: number): PullRequest {
  const padded = String(num).padStart(2, "0");
  return {
    id: `pr-${padded}`,
    number: num,
    headBranch: `feat/change-${padded}`,
    headSha: `head-sha-${padded}-v1`,
    treeSha: `tree-sha-${padded}-v1`,
    baseSha: "base-sha-0001",
    priority: 0,
    hasMergeConflict: false,
    requiredChecksPassed: true,
    humanApproved: true,
    botApproved: false,
    updatedAt: `2026-01-01T00:${padded}:00.000Z`,
  };
}

async function runDemo(): Promise<void> {
  const clock = new ControllableClock(Date.parse("2026-01-01T01:00:00.000Z"));
  const git = new InMemoryGitProvider("main", "base-sha-0001");
  const store = new InMemoryStateStore(clock.now);
  const repair = new InMemoryRepairDispatcher();
  const notifier = new InMemoryNotifier();

  // PR-05 is broken on v1 (fixed after quarantine repair); PR-09 triggers a 1-time flaky failure
  const brokenCommits = new Set<string>(["head-sha-05-v1"]);
  let flakyTriggeredOnce = false;

  const ci = new InMemoryCiProvider((batch) => {
    for (const prId of batch.prIds) {
      if (prId === "pr-05" && brokenCommits.has("head-sha-05-v1")) {
        return {
          status: "failed",
          failedCheckNames: ["ci/merge-group-verify"],
          durationMs: 240_000,
        };
      }
    }
    if (batch.prIds.includes("pr-09") && !flakyTriggeredOnce) {
      flakyTriggeredOnce = true;
      return {
        status: "flaky",
        failedCheckNames: ["ci/merge-group-verify"],
        durationMs: 180_000,
      };
    }
    return {
      status: "passed",
      failedCheckNames: [],
      durationMs: 210_000,
    };
  });

  const config = createQueueConfig({
    targetBranch: "main",
    maxBatchSize: 6,
    minBatchSize: 1,
    mergeMode: "standalone",
    approvalPolicy: "human_only",
    maxRetriesPerPr: 2,
    flakyRetryLimit: 1,
    requiredCheckNames: ["ci/merge-group-verify"],
    manualWorkflowJobNames: ["manual/debug-check-do-not-protect"],
  });

  const engine = new QueueEngine({
    config,
    envFingerprint: "node22-lockfile-abc123",
    git,
    ci,
    store,
    repair,
    notifier,
    clock: clock.now,
  });

  const prs = Array.from({ length: 12 }, (_, idx) => makePr(idx + 1));
  for (const pr of prs) {
    git.upsertPullRequest(pr);
    await engine.onEvent({
      type: "ci_pass",
      prId: pr.id,
      headSha: pr.headSha,
      treeSha: pr.treeSha,
    });
  }

  let repairedOnce = false;
  for (let step = 0; step < 20; step += 1) {
    clock.advance(15_000);
    await engine.tick();

    // Simulate an automated coding agent pushing a clean fix to `feat/change-05` after quarantine
    const pr05State = await store.getState("pr-05");
    if (!repairedOnce && pr05State?.state === "QUARANTINED") {
      repairedOnce = true;
      brokenCommits.delete("head-sha-05-v1");
      const fixed = git.updatePullRequest("pr-05", {
        headSha: "head-sha-05-v2",
        treeSha: "tree-sha-05-v2",
        requiredChecksPassed: true,
      });
      await engine.onEvent({
        type: "pr_updated",
        prId: "pr-05",
        headSha: fixed.headSha,
        treeSha: fixed.treeSha,
      });
      await engine.onEvent({
        type: "ci_pass",
        prId: "pr-05",
        headSha: fixed.headSha,
        treeSha: fixed.treeSha,
      });
    }

    const merged = await store.listByState("MERGED");
    if (merged.length === 12) {
      break;
    }
  }

  const rows: Array<{
    PR: string;
    Profile: string;
    FinalState: string;
    Retries: number;
    FlakyRetries: number;
  }> = [];

  for (const pr of prs) {
    const st = await store.getState(pr.id);
    const profile =
      pr.id === "pr-05"
        ? "broken -> auto-repaired"
        : pr.id === "pr-09"
          ? "flaky -> auto-retried"
          : "healthy";
    rows.push({
      PR: pr.id,
      Profile: profile,
      FinalState: st?.state ?? "UNKNOWN",
      Retries: st?.retryCount ?? 0,
      FlakyRetries: st?.flakyRetryCount ?? 0,
    });
  }

  console.log("\n=== adaptive-batch-merge-queue: 12-PR Simulation Results ===");
  console.table(rows);

  const metrics = engine.getMetrics();
  console.log("=== Queue Metrics Summary ===");
  console.table([metrics]);
}

runDemo().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});

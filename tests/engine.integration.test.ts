import { describe, expect, it } from "vitest";
import {
  ControllableClock,
  ENQUEUE_PULL_REQUEST_MUTATION,
  FetchGitHubClient,
  GitHubHybridGitProvider,
  InMemoryCiProvider,
  InMemoryGitProvider,
  InMemoryNotifier,
  InMemoryRepairDispatcher,
  InMemoryStateStore,
  QueueEngine,
  WebhookRepairDispatcher,
  buildRepairHandoffPayload,
  createQueueConfig,
  recordTreePass,
  signRepairWebhookBody,
  type PullRequest,
} from "../src/index.js";

function makePr(num: number, overrides: Partial<PullRequest> = {}): PullRequest {
  const padded = String(num).padStart(2, "0");
  return {
    id: `pr-${padded}`,
    number: num,
    headBranch: `feat/item-${padded}`,
    headSha: `sha-${padded}-v1`,
    treeSha: `tree-${padded}-v1`,
    baseSha: "base-001",
    priority: 0,
    hasMergeConflict: false,
    requiredChecksPassed: true,
    humanApproved: true,
    botApproved: false,
    updatedAt: `2026-01-01T00:${padded}:00.000Z`,
    ...overrides,
  };
}

describe("QueueEngine integration", () => {
  it("runs a 12-PR pipeline (10 healthy, 1 broken auto-repaired, 1 flaky) with honest metrics", async () => {
    const clock = new ControllableClock(10_000_000);
    const git = new InMemoryGitProvider("main", "base-001");
    const store = new InMemoryStateStore(clock.now);
    const repair = new InMemoryRepairDispatcher();
    const notifier = new InMemoryNotifier();

    let pr05Broken = true;
    let pr09Flaked = false;

    const ci = new InMemoryCiProvider((batch) => {
      if (batch.prIds.includes("pr-05") && pr05Broken) {
        return {
          status: "failed",
          failedCheckNames: ["ci/merge-group-verify"],
          durationMs: 200_000,
        };
      }
      if (batch.prIds.includes("pr-09") && !pr09Flaked) {
        pr09Flaked = true;
        return {
          status: "flaky",
          failedCheckNames: ["ci/merge-group-verify"],
          durationMs: 150_000,
        };
      }
      return {
        status: "passed",
        failedCheckNames: [],
        durationMs: 180_000,
      };
    });

    const engine = new QueueEngine({
      config: createQueueConfig({
        maxBatchSize: 6,
        approvalPolicy: "human_only",
        inferSingleCulpritWhenSiblingPasses: true,
      }),
      envFingerprint: "fp-prod",
      git,
      ci,
      store,
      repair,
      notifier,
      clock: clock.now,
    });

    for (let i = 1; i <= 12; i += 1) {
      const pr = makePr(i);
      git.upsertPullRequest(pr);
      await engine.onEvent({
        type: "ci_pass",
        prId: pr.id,
        headSha: pr.headSha,
        treeSha: pr.treeSha,
      });
    }

    // Drive ticks until pr-05 is isolated & quarantined
    for (let t = 0; t < 8; t += 1) {
      clock.advance(5_000);
      await engine.tick();
      const s05 = await store.getState("pr-05");
      if (s05?.state === "QUARANTINED") {
        break;
      }
    }

    expect((await store.getState("pr-05"))?.state).toBe("QUARANTINED");
    expect(repair.dispatches).toHaveLength(1);
    expect(repair.dispatches[0]?.prId).toBe("pr-05");
    // Sibling-pass inference: [pr-04, pr-05] failed -> [pr-04] passed -> [pr-05] was NEVER run solo!
    const soloPr05Runs = ci.triggeredRuns.filter(
      (r) => r.prIds.length === 1 && r.prIds[0] === "pr-05",
    );
    expect(soloPr05Runs).toHaveLength(0);

    // Repair agent pushes a fix to pr-05's headBranch
    pr05Broken = false;
    git.updatePullRequest("pr-05", {
      headSha: "sha-05-v2",
      treeSha: "tree-05-v2",
      requiredChecksPassed: true,
    });
    await engine.onEvent({
      type: "pr_updated",
      prId: "pr-05",
      headSha: "sha-05-v2",
      treeSha: "tree-05-v2",
    });
    expect((await store.getState("pr-05"))?.state).toBe("WAITING");
    await engine.onEvent({
      type: "ci_pass",
      prId: "pr-05",
      headSha: "sha-05-v2",
      treeSha: "tree-05-v2",
    });

    for (let t = 0; t < 10; t += 1) {
      clock.advance(5_000);
      await engine.tick();
    }

    const merged = await store.listByState("MERGED");
    expect(merged).toHaveLength(12);
    expect(git.activeBranches.size).toBe(0);

    const metrics = engine.getMetrics();
    expect(metrics.mergedTotal).toBe(12);
    expect(metrics.flakyRetries).toBe(1);
    // pr-05 (quarantine -> repair -> merge) + batch containing pr-09 (flaky retry -> merge)
    expect(metrics.autoRecoveredCount).toBeGreaterThanOrEqual(2);
    expect(metrics.humanInterventionCount).toBe(0);
  });

  it("isolates 2 poisoned PRs in the same batch of 6 (including adjacent pair) while merging all 4 healthy PRs", async () => {
    const clock = new ControllableClock(20_000_000);
    const git = new InMemoryGitProvider("main", "base-001");
    const store = new InMemoryStateStore(clock.now);
    const repair = new InMemoryRepairDispatcher();
    const notifier = new InMemoryNotifier();

    // Poison BOTH pr-01 and pr-02 (adjacent in left half!) to verify sibling inference does not misfire when left fails
    const poisoned = new Set(["pr-01", "pr-02"]);
    const ci = new InMemoryCiProvider((batch) => {
      const hitBad = batch.prIds.some((id) => poisoned.has(id));
      return {
        status: hitBad ? "failed" : "passed",
        failedCheckNames: hitBad ? ["ci/merge-group-verify"] : [],
        durationMs: 100_000,
      };
    });

    const engine = new QueueEngine({
      config: createQueueConfig({
        maxBatchSize: 6,
        maxRetriesPerPr: 0, // immediate escalation to verify humanInterventionCount separation
      }),
      envFingerprint: "fp-1",
      git,
      ci,
      store,
      repair,
      notifier,
      clock: clock.now,
    });

    for (let i = 1; i <= 6; i += 1) {
      const pr = makePr(i);
      git.upsertPullRequest(pr);
      await engine.onEvent({ type: "manual_enqueue", prId: pr.id });
    }

    for (let t = 0; t < 12; t += 1) {
      clock.advance(1_000);
      await engine.tick();
    }

    expect((await store.getState("pr-01"))?.state).toBe("ESCALATED");
    expect((await store.getState("pr-02"))?.state).toBe("ESCALATED");
    for (const healthyId of ["pr-03", "pr-04", "pr-05", "pr-06"]) {
      expect((await store.getState(healthyId))?.state).toBe("MERGED");
    }

    const metrics = engine.getMetrics();
    expect(metrics.mergedTotal).toBe(4);
    expect(metrics.humanInterventionCount).toBe(2);
    expect(metrics.autoRecoveredCount).toBe(0);
  });

  it("skips CI execution on identical git tree SHA cache hit and records saved CI duration", async () => {
    const clock = new ControllableClock(30_000_000);
    const git = new InMemoryGitProvider("main", "base-777");
    const store = new InMemoryStateStore(clock.now);
    const ci = new InMemoryCiProvider();

    const pr = makePr(1, { baseSha: "base-777", treeSha: "verified-tree-sha" });
    git.upsertPullRequest(pr);
    git.setCombinedTreeOverride("base-777", ["pr-01"], "exact-combined-tree-999");

    await recordTreePass(store, {
      targetBranch: "main",
      treeSha: "exact-combined-tree-999",
      envFingerprint: "env-lock-1",
      durationMs: 310_000,
      sourceRunId: "prior-run-1",
      cachedAt: clock.now() - 5_000,
    });

    const engine = new QueueEngine({
      config: createQueueConfig({ targetBranch: "main" }),
      envFingerprint: "env-lock-1",
      git,
      ci,
      store,
      repair: new InMemoryRepairDispatcher(),
      notifier: new InMemoryNotifier(),
      clock: clock.now,
    });

    await engine.onEvent({ type: "manual_enqueue", prId: "pr-01" });
    const summary = await engine.tick();

    expect(summary.cacheHitBatchId).toBeDefined();
    expect(ci.triggeredRuns).toHaveLength(0);
    expect((await store.getState("pr-01"))?.state).toBe("MERGED");
    expect(engine.getMetrics().ciCacheHits).toBe(1);
    expect(engine.getMetrics().estimatedCiMsSaved).toBe(310_000);
  });

  it("handles integration merge conflicts, mid-batch human review revocation, and base_updated stale cancellation", async () => {
    const clock = new ControllableClock(40_000_000);
    const git = new InMemoryGitProvider("main", "base-100");
    const store = new InMemoryStateStore(clock.now);
    // Do NOT auto-complete CI so batches stay in TESTING while mid-flight events arrive
    const ci = new InMemoryCiProvider();
    ci.setThrowOnCancelCompleted(true);

    const engine = new QueueEngine({
      config: createQueueConfig({
        approvalPolicy: "human_only",
        cancelStaleBatches: true,
      }),
      envFingerprint: "env-1",
      git,
      ci,
      store,
      repair: new InMemoryRepairDispatcher(),
      notifier: new InMemoryNotifier(),
      clock: clock.now,
    });

    for (const i of [1, 2, 3]) {
      git.upsertPullRequest(makePr(i, { baseSha: "base-100" }));
      await engine.onEvent({ type: "manual_enqueue", prId: `pr-0${String(i)}` });
    }

    // pr-02 conflicts only when merged into the combined integration branch
    git.setIntegrationConflict("pr-02", true);
    await engine.tick();

    expect((await store.getState("pr-02"))?.state).toBe("WAITING");
    expect((await store.getState("pr-02"))?.lastError).toBe("merge_conflict_on_integration");
    expect((await store.getState("pr-01"))?.state).toBe("TESTING");
    expect((await store.getState("pr-03"))?.state).toBe("TESTING");

    // Non-human review revocation is ignored under human_only policy
    await engine.onEvent({ type: "review_revoked", prId: "pr-01", isHuman: false });
    expect((await store.getState("pr-01"))?.state).toBe("TESTING");

    // Human review revocation demotes pr-01 to WAITING, cancels batch, and re-enqueues pr-03
    git.updatePullRequest("pr-01", { humanApproved: false });
    await engine.onEvent({ type: "review_revoked", prId: "pr-01", isHuman: true });
    expect((await store.getState("pr-01"))?.state).toBe("WAITING");
    expect((await store.getState("pr-03"))?.state).toBe("ENQUEUED");

    // Start batch for pr-03, simulate race where run completed just before base_updated cancels it
    await engine.tick();
    const lastRun = ci.triggeredRuns.at(-1);
    expect(lastRun).toBeDefined();
    ci.completeRun(lastRun!.runId, { status: "passed", failedCheckNames: [], durationMs: 10_000 });

    git.setTargetBaseSha("main", "base-200");
    await expect(
      engine.onEvent({ type: "base_updated", targetBranch: "main", newBaseSha: "base-200" }),
    ).resolves.toBeUndefined();
    expect((await store.getState("pr-03"))?.state).toBe("ENQUEUED");
    expect(engine.getMetrics().staleRunsCancelled).toBe(1);
  });

  it("integrates with GitHub Enterprise Native Merge Queue in hybrid mode and signs repair webhooks", async () => {
    const clock = new ControllableClock(50_000_000);
    const store = new InMemoryStateStore(clock.now);
    const graphqlCalls: Array<{ query: string; variables: unknown }> = [];
    const webhookCalls: Array<{ sig: string; body: string }> = [];

    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/graphql")) {
        const parsed = JSON.parse(String(init?.body)) as { query: string; variables: unknown };
        graphqlCalls.push(parsed);
        return new Response(
          JSON.stringify({
            data: { enqueuePullRequest: { mergeQueueEntry: { id: "MQE_1", state: "QUEUED", position: 1 } } },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/git/ref/heads/main")) {
        return new Response(JSON.stringify({ object: { sha: "base-hybrid-1" } }), { status: 200 });
      }
      if (url.includes("/git/refs/heads/")) {
        return new Response(null, { status: 204 });
      }
      if (url.startsWith("https://orchestrator.example.test/repair")) {
        const headers = init?.headers as Record<string, string>;
        webhookCalls.push({
          sig: headers["X-MQ-Signature-256"] ?? "",
          body: String(init?.body),
        });
        return new Response(JSON.stringify({ accepted: true }), { status: 202 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    const pr1 = makePr(1, { baseSha: "base-hybrid-1" });
    const ghClient = new FetchGitHubClient({
      apiBaseUrl: "https://ghe.example.test/api/v3",
      graphqlUrl: "https://ghe.example.test/api/graphql",
      getInstallationToken: async () => "ghs_ephemeral_installation_token",
      fetchImpl: mockFetch,
    });
    ghClient.getPullRequest = async () => pr1;
    ghClient.createIntegrationBranch = async () => ({
      ok: true,
      branch: "mq/hybrid-batch-1",
      combinedTreeSha: "hybrid-tree-1",
    });

    const git = new GitHubHybridGitProvider({
      owner: "acme",
      repo: "platform",
      client: ghClient,
      resolvePrIdentity: (prId) => ({ number: Number(prId.replace("pr-", "")), nodeId: `PR_node_${prId}` }),
    });

    const webhookRepair = new WebhookRepairDispatcher({
      webhookUrl: "https://orchestrator.example.test/repair",
      hmacSecret: "test-webhook-secret",
      fetchImpl: mockFetch,
      resolvePayloadContext: async (_prId, failedChecks) =>
        buildRepairHandoffPayload({
          pr: pr1,
          failedCheckNames: failedChecks,
          attempt: 1,
          maxRetries: 2,
        }),
    });

    const ci = new InMemoryCiProvider(() => ({
      status: "passed",
      failedCheckNames: [],
      durationMs: 95_000,
    }));

    const engine = new QueueEngine({
      config: createQueueConfig({ mergeMode: "hybrid" }),
      envFingerprint: "fp-hybrid",
      git,
      ci,
      store,
      repair: webhookRepair,
      notifier: new InMemoryNotifier(),
      clock: clock.now,
    });

    await engine.onEvent({ type: "manual_enqueue", prId: "pr-01" });
    await engine.tick(); // launches batch
    await engine.tick(); // polls pass -> enqueues into GitHub Native Merge Queue

    expect((await store.getState("pr-01"))?.state).toBe("MERGING_NATIVE");
    expect(graphqlCalls).toHaveLength(1);
    expect(graphqlCalls[0]?.query).toBe(ENQUEUE_PULL_REQUEST_MUTATION);
    expect(graphqlCalls[0]?.variables).toEqual({ input: { pullRequestId: "PR_node_pr-01" } });

    // Confirm native merge completion
    await engine.confirmNativeMerge("pr-01");
    expect((await store.getState("pr-01"))?.state).toBe("MERGED");
    expect(engine.getMetrics().mergedTotal).toBe(1);

    // Also verify HMAC-SHA256 signed repair webhook dispatch
    await webhookRepair.dispatchRepair("pr-01", "test_quarantine", ["ci/merge-group-verify"]);
    expect(webhookCalls).toHaveLength(1);
    expect(webhookCalls[0]?.sig).toBe(signRepairWebhookBody(webhookCalls[0]!.body, "test-webhook-secret"));
  });
});

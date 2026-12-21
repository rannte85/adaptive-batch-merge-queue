import { describe, expect, it } from "vitest";
import {
  CheckNameCollisionError,
  CiPendingError,
  ControllableClock,
  FetchGitHubClient,
  GITHUB_ACTIONS_APP_ID,
  GitHubActionsCiProvider,
  GitHubHybridGitProvider,
  InMemoryCiProvider,
  InMemoryNotifier,
  InMemoryRepairDispatcher,
  QueueEngine,
  SqliteStateStore,
  createQueueConfig,
  createReadOnlyFetchGuard,
  evaluateBranchProtectionPreflight,
  resolveBatchRequiredChecks,
  resolveEntryRequiredChecks,
  type DryRunRecorder,
} from "../src/index.js";

describe("Production GitHub Adapters & Branch-Protection SHA Mismatch Solutions", () => {
  it("hydrates real PR checks, reviews (human vs bot), priority labels, and isolates 409 conflicts during integration branch creation", async () => {
    const deletedRefs: string[] = [];

    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "GET" && url.endsWith("/pulls/11")) {
        return new Response(
          JSON.stringify({
            number: 11,
            node_id: "PR_node_11",
            draft: false,
            mergeable: true,
            mergeable_state: "clean",
            updated_at: "2026-01-01T00:11:00Z",
            labels: [{ name: "mq:ready" }, { name: "mq:priority-high" }],
            head: { ref: "feat/eleven", sha: "head-11" },
            base: { sha: "base-main" },
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url.endsWith("/pulls/12")) {
        return new Response(
          JSON.stringify({
            number: 12,
            node_id: "PR_node_12",
            draft: false,
            mergeable: true,
            updated_at: "2026-01-01T00:12:00Z",
            labels: [{ name: "mq:ready" }],
            head: { ref: "feat/twelve", sha: "head-12" },
            base: { sha: "base-main" },
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url.includes("/git/commits/")) {
        return new Response(JSON.stringify({ tree: { sha: "tree-abc" } }), { status: 200 });
      }
      if (method === "GET" && url.includes("/check-runs")) {
        return new Response(
          JSON.stringify({
            check_runs: [
              { id: 1, name: "test", status: "completed", conclusion: "success" },
              { id: 2, name: "release-gate-tests", status: "completed", conclusion: "success" },
            ],
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url.includes("/status")) {
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 });
      }
      if (method === "GET" && url.includes("/reviews")) {
        return new Response(
          JSON.stringify([
            { state: "APPROVED", user: { id: 100, type: "Bot" } },
            { state: "APPROVED", user: { id: 200, type: "User" } },
          ]),
          { status: 200 },
        );
      }
      if (method === "POST" && url.endsWith("/git/refs")) {
        return new Response(JSON.stringify({ ref: "refs/heads/mq/tmp-batch" }), { status: 201 });
      }
      if (method === "POST" && url.endsWith("/merges")) {
        const body = JSON.parse(String(init?.body)) as { head: string };
        if (body.head === "head-12") {
          return new Response(JSON.stringify({ message: "Merge conflict" }), { status: 409 });
        }
        return new Response(
          JSON.stringify({ sha: "merged-11", commit: { tree: { sha: "tree-merged-11" } } }),
          { status: 201 },
        );
      }
      if (method === "DELETE" && url.includes("/git/refs/heads/")) {
        deletedRefs.push(url);
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected ${method} ${url}`);
    }) as typeof fetch;

    const client = new FetchGitHubClient({
      getInstallationToken: async () => "token-1",
      requiredCheckNames: ["test", "release-gate-tests"],
      fetchImpl: mockFetch,
    });

    const pr11 = await client.getPullRequest("acme", "service", 11);
    expect(pr11.requiredChecksPassed).toBe(true);
    expect(pr11.humanApproved).toBe(true);
    expect(pr11.botApproved).toBe(true);
    expect(pr11.priority).toBe(100);

    const conflictOutcome = await client.createIntegrationBranch!(
      "acme",
      "service",
      "base-main",
      [11, 12],
    );
    expect(conflictOutcome).toEqual({
      ok: false,
      conflictPrId: "pr-12",
      reason: "merge_conflict",
    });
    expect(deletedRefs).toHaveLength(1);
  });

  it("solves branch-protection SHA mismatch via Strategy 1: squash_with_check_mirror (including strict 405 branch-update recovery)", async () => {
    const clock = new ControllableClock(5_000_000);
    const store = new SqliteStateStore({ dbPath: ":memory:", clock: clock.now });
    const checkMirrorCalls: Array<{ head_sha: string; name: string }> = [];
    const mergeCalls: Array<{ pr: number; sha: string; method: string }> = [];
    let pr2HeadSha = "sha-pr2-old";
    let pr2UpdatedOnce = false;

    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "GET" && url.includes("/git/ref/heads/main")) {
        return new Response(JSON.stringify({ object: { sha: "base-001" } }), { status: 200 });
      }
      if (method === "GET" && url.endsWith("/pulls/1")) {
        return new Response(
          JSON.stringify({
            number: 1,
            node_id: "PR_1",
            mergeable: true,
            updated_at: "2026-01-01T00:01:00Z",
            head: { ref: "feat/one", sha: "sha-pr1" },
            base: { sha: "base-001" },
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url.endsWith("/pulls/2")) {
        return new Response(
          JSON.stringify({
            number: 2,
            node_id: "PR_2",
            mergeable: true,
            updated_at: "2026-01-01T00:02:00Z",
            head: { ref: "feat/two", sha: pr2HeadSha },
            base: { sha: "base-001" },
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url.includes("/git/commits/")) {
        return new Response(JSON.stringify({ tree: { sha: "tree-x" } }), { status: 200 });
      }
      if (method === "GET" && url.includes("/check-runs")) {
        return new Response(
          JSON.stringify({
            check_runs: [{ id: 1, name: "ci/gate", status: "completed", conclusion: "success" }],
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url.includes("/status")) {
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 });
      }
      if (method === "GET" && url.includes("/reviews")) {
        return new Response(
          JSON.stringify([{ state: "APPROVED", user: { id: 1, type: "User" } }]),
          { status: 200 },
        );
      }
      if (method === "POST" && url.endsWith("/git/refs")) {
        return new Response(JSON.stringify({ ref: "ok" }), { status: 201 });
      }
      if (method === "POST" && url.endsWith("/merges")) {
        return new Response(
          JSON.stringify({ sha: "batch-tip-sha", commit: { tree: { sha: "combined-tree-12" } } }),
          { status: 201 },
        );
      }
      if (method === "POST" && url.endsWith("/check-runs")) {
        const body = JSON.parse(String(init?.body)) as { head_sha: string; name: string };
        checkMirrorCalls.push({ head_sha: body.head_sha, name: body.name });
        return new Response(JSON.stringify({ id: 999 }), { status: 201 });
      }
      if (method === "PUT" && url.endsWith("/pulls/1/merge")) {
        const body = JSON.parse(String(init?.body)) as { sha: string; merge_method: string };
        mergeCalls.push({ pr: 1, sha: body.sha, method: body.merge_method });
        return new Response(JSON.stringify({ merged: true, sha: "squash-1" }), { status: 200 });
      }
      if (method === "PUT" && url.endsWith("/pulls/2/merge")) {
        const body = JSON.parse(String(init?.body)) as { sha: string; merge_method: string };
        mergeCalls.push({ pr: 2, sha: body.sha, method: body.merge_method });
        if (!pr2UpdatedOnce) {
          return new Response(
            JSON.stringify({ merged: false, message: "Head branch is out of date with base" }),
            { status: 405 },
          );
        }
        return new Response(JSON.stringify({ merged: true, sha: "squash-2" }), { status: 200 });
      }
      if (method === "PUT" && url.endsWith("/pulls/2/update-branch")) {
        pr2UpdatedOnce = true;
        pr2HeadSha = "sha-pr2-rebased";
        return new Response(JSON.stringify({ message: "Updating pull request branch." }), {
          status: 202,
        });
      }
      if (method === "DELETE" && url.includes("/git/refs/heads/")) {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected ${method} ${url}`);
    }) as typeof fetch;

    try {
      const ghClient = new FetchGitHubClient({
        getInstallationToken: async () => "ghs_app_token",
        requiredCheckNames: ["ci/gate"],
        fetchImpl: mockFetch,
      });

      const git = new GitHubHybridGitProvider({
        owner: "acme",
        repo: "protected-app",
        client: ghClient,
        standaloneMergeStrategy: "squash_with_check_mirror",
        pullRequestMergeMethod: "squash",
        requiredCheckNames: ["ci/gate"],
      });

      const ci = new InMemoryCiProvider(() => ({
        status: "passed",
        failedCheckNames: [],
        durationMs: 60_000,
      }));

      const engine = new QueueEngine({
        config: createQueueConfig({
          mergeMode: "standalone",
          requiredCheckNames: ["ci/gate"],
        }),
        envFingerprint: "fp-1",
        git,
        ci,
        store,
        repair: new InMemoryRepairDispatcher(),
        notifier: new InMemoryNotifier(),
        clock: clock.now,
      });

      await engine.onEvent({ type: "manual_enqueue", prId: "pr-1" });
      await engine.onEvent({ type: "manual_enqueue", prId: "pr-2" });
      await engine.tick(); // launches batch
      await engine.tick(); // resolves batch -> mirrors checks -> merges PR #1 -> 405 on PR #2 -> updates branch -> re-mirrors check -> merges PR #2!

      expect((await store.getState("pr-1"))?.state).toBe("MERGED");
      expect((await store.getState("pr-2"))?.state).toBe("MERGED");

      expect(checkMirrorCalls).toEqual([
        { head_sha: "sha-pr1", name: "ci/gate" },
        { head_sha: "sha-pr2-old", name: "ci/gate" },
        { head_sha: "sha-pr2-rebased", name: "ci/gate" },
      ]);
      expect(mergeCalls).toEqual([
        { pr: 1, sha: "sha-pr1", method: "squash" },
        { pr: 2, sha: "sha-pr2-old", method: "squash" },
        { pr: 2, sha: "sha-pr2-rebased", method: "squash" },
      ]);
    } finally {
      store.close();
    }
  });

  it("solves branch-protection SHA mismatch via Strategy 2: fast_forward_train and verifies GitHubActionsCiProvider + read-only dry-run guard", async () => {
    const callOrder: string[] = [];

    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "GET" && url.includes("/git/ref/heads/main")) {
        return new Response(JSON.stringify({ object: { sha: "base-ff-1" } }), { status: 200 });
      }
      if (method === "GET" && url.includes("/git/ref/heads/mq/")) {
        return new Response(JSON.stringify({ object: { sha: "verified-batch-tip-sha" } }), {
          status: 200,
        });
      }
      if (method === "GET" && url.endsWith("/pulls/7")) {
        return new Response(
          JSON.stringify({
            number: 7,
            node_id: "PR_7",
            mergeable: true,
            updated_at: "2026-01-01T00:07:00Z",
            head: { ref: "feat/seven", sha: "sha-7" },
            base: { sha: "base-ff-1" },
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url.includes("/git/commits/")) {
        return new Response(JSON.stringify({ tree: { sha: "tree-7" } }), { status: 200 });
      }
      if (method === "GET" && url.includes("/commits/") && url.includes("/check-runs")) {
        return new Response(
          JSON.stringify({
            check_runs: [
              {
                id: 55,
                name: "ci/merge-group-verify",
                status: "completed",
                conclusion: "success",
                started_at: "2026-01-01T01:00:00Z",
                completed_at: "2026-01-01T01:02:00Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url.includes("/status")) {
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 });
      }
      if (method === "GET" && url.includes("/reviews")) {
        return new Response(
          JSON.stringify([{ state: "APPROVED", user: { id: 1, type: "User" } }]),
          { status: 200 },
        );
      }
      if (method === "POST" && url.endsWith("/git/refs")) {
        callOrder.push("create_batch_ref");
        return new Response(JSON.stringify({ ref: "ok" }), { status: 201 });
      }
      if (method === "POST" && url.endsWith("/merges")) {
        callOrder.push("merge_into_batch");
        return new Response(
          JSON.stringify({
            sha: "verified-batch-tip-sha",
            commit: { tree: { sha: "tree-combined-7" } },
          }),
          { status: 201 },
        );
      }
      if (method === "PATCH" && url.endsWith("/git/refs/heads/main")) {
        const body = JSON.parse(String(init?.body)) as { sha: string; force: boolean };
        expect(body).toEqual({ sha: "verified-batch-tip-sha", force: false });
        callOrder.push("fast_forward_main");
        return new Response(JSON.stringify({ object: { sha: body.sha } }), { status: 200 });
      }
      if (method === "DELETE" && url.includes("/git/refs/heads/mq/")) {
        callOrder.push("delete_batch_ref");
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected ${method} ${url}`);
    }) as typeof fetch;

    const store = new SqliteStateStore({ dbPath: ":memory:" });
    try {
      const ghClient = new FetchGitHubClient({
        getInstallationToken: async () => "token",
        requiredCheckNames: ["ci/merge-group-verify"],
        fetchImpl: mockFetch,
      });
      const git = new GitHubHybridGitProvider({
        owner: "acme",
        repo: "ff-repo",
        client: ghClient,
        standaloneMergeStrategy: "fast_forward_train",
      });
      const ci = new GitHubActionsCiProvider({
        owner: "acme",
        repo: "ff-repo",
        getInstallationToken: async () => "token",
        requiredCheckNames: ["ci/merge-group-verify"],
        fetchImpl: mockFetch,
      });

      const engine = new QueueEngine({
        config: createQueueConfig({
          mergeMode: "standalone",
          requiredCheckNames: ["ci/merge-group-verify"],
        }),
        envFingerprint: "fp-ff",
        git,
        ci,
        store,
        repair: new InMemoryRepairDispatcher(),
        notifier: new InMemoryNotifier(),
      });

      await engine.onEvent({ type: "manual_enqueue", prId: "pr-7" });
      await engine.tick(); // creates batch & triggers GitHubActionsCiProvider
      await engine.tick(); // polls green check-run -> fast-forwards main BEFORE deleting ephemeral batch ref!

      expect((await store.getState("pr-7"))?.state).toBe("MERGED");
      expect(callOrder).toEqual([
        "create_batch_ref",
        "merge_into_batch",
        "fast_forward_main",
        "delete_batch_ref",
      ]);

      // Also verify CiPendingError when check_runs are still queued
      const pendingCi = new GitHubActionsCiProvider({
        owner: "acme",
        repo: "ff-repo",
        getInstallationToken: async () => "token",
        requiredCheckNames: ["ci/merge-group-verify"],
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              check_runs: [{ id: 1, name: "ci/merge-group-verify", status: "in_progress", conclusion: null }],
            }),
            { status: 200 },
          )) as typeof fetch,
      });
      await expect(pendingCi.getRunStatus("gh-branch:mq/tmp-1")).rejects.toThrow(CiPendingError);

      // Verify Read-Only Dry-Run Fetch Guard blocks any POST/PUT/PATCH/DELETE
      const recorder: DryRunRecorder = { plannedActions: [], readRequests: 0, blockedMutations: 0 };
      const guarded = createReadOnlyFetchGuard(mockFetch, recorder);
      await expect(
        guarded("https://api.github.com/repos/acme/ff-repo/merges", { method: "POST" }),
      ).rejects.toThrow("DRY-RUN GUARD");
      expect(recorder.blockedMutations).toBe(1);
    } finally {
      store.close();
    }
  });

  it("separates entryRequiredChecks ([], or lightweight lint) from batchRequiredChecks while preserving requiredCheckNames fallback", async () => {
    // 1. Backward compatibility when entryRequiredChecks / batchRequiredChecks are omitted
    const legacyCfg = createQueueConfig({ requiredCheckNames: ["ci/all"] });
    expect(resolveEntryRequiredChecks(legacyCfg)).toEqual(["ci/all"]);
    expect(resolveBatchRequiredChecks(legacyCfg)).toEqual(["ci/all"]);

    // 2. Explicit split: entryRequiredChecks: [] (skip heavy CI per PR) vs batchRequiredChecks: ["test", "e2e"]
    const splitCfg = createQueueConfig({
      requiredCheckNames: ["test", "e2e"],
      entryRequiredChecks: [],
      batchRequiredChecks: ["test", "e2e"],
      manualWorkflowJobNames: ["manual/diag"],
    });
    expect(resolveEntryRequiredChecks(splitCfg)).toEqual([]);
    expect(resolveBatchRequiredChecks(splitCfg)).toEqual(["test", "e2e"]);

    // Collision guard checks both entryRequiredChecks and batchRequiredChecks
    expect(
      () =>
        new QueueEngine({
          config: createQueueConfig({
            requiredCheckNames: [],
            entryRequiredChecks: ["ci/fast-lint"],
            batchRequiredChecks: ["ci/heavy-e2e"],
            manualWorkflowJobNames: ["CI/HEAVY-E2E"],
          }),
          envFingerprint: "fp",
          git: new GitHubHybridGitProvider({
            owner: "acme",
            repo: "split",
            client: new FetchGitHubClient({ getInstallationToken: async () => "t" }),
          }),
          ci: new InMemoryCiProvider(),
          store: new SqliteStateStore({ dbPath: ":memory:" }),
          repair: new InMemoryRepairDispatcher(),
          notifier: new InMemoryNotifier(),
        }),
    ).toThrow(CheckNameCollisionError);

    // 3. PR with ZERO check runs on head.sha passes entry gate when entryRequiredChecks: []
    const mockZeroChecksFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/pulls/42")) {
        return new Response(
          JSON.stringify({
            number: 42,
            node_id: "PR_42",
            draft: false,
            mergeable: true,
            updated_at: "2026-01-01T00:42:00Z",
            head: { ref: "feat/no-per-pr-ci", sha: "sha-42" },
            base: { sha: "base-main" },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/git/commits/")) {
        return new Response(JSON.stringify({ tree: { sha: "tree-42" } }), { status: 200 });
      }
      if (url.includes("/check-runs")) {
        return new Response(JSON.stringify({ check_runs: [] }), { status: 200 });
      }
      if (url.includes("/status")) {
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 });
      }
      if (url.includes("/reviews")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as typeof fetch;

    const emptyEntryClient = new FetchGitHubClient({
      getInstallationToken: async () => "tok",
      requiredCheckNames: ["test", "e2e"],
      entryRequiredChecks: [],
      fetchImpl: mockZeroChecksFetch,
    });
    const pr42 = await emptyEntryClient.getPullRequest("acme", "split", 42);
    expect(pr42.requiredChecksPassed).toBe(true);

    // Conversely, with lightweight entryRequiredChecks: ["ci/lint"], 0 check runs is rejected
    const lintEntryClient = new FetchGitHubClient({
      getInstallationToken: async () => "tok",
      entryRequiredChecks: ["ci/lint"],
      fetchImpl: mockZeroChecksFetch,
    });
    const pr42Blocked = await lintEntryClient.getPullRequest("acme", "split", 42);
    expect(pr42Blocked.requiredChecksPassed).toBe(false);
  });

  it("detects pinned app_id=15368 (GitHub Actions) on branch protection and warns on squash_with_check_mirror conflict", async () => {
    const mockProtectionFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/branches/main/protection")) {
        return new Response(
          JSON.stringify({
            enforce_admins: { enabled: true },
            required_status_checks: {
              strict: false,
              contexts: ["test", "release-gate-tests", "mobile-tests"],
              checks: [
                { context: "test", app_id: GITHUB_ACTIONS_APP_ID },
                { context: "release-gate-tests", app_id: GITHUB_ACTIONS_APP_ID },
                { context: "mobile-tests", app_id: GITHUB_ACTIONS_APP_ID },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/rules/branches/main")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as typeof fetch;

    const client = new FetchGitHubClient({
      getInstallationToken: async () => "tok",
      fetchImpl: mockProtectionFetch,
    });

    const gitSquash = new GitHubHybridGitProvider({
      owner: "acme",
      repo: "pinned-actions",
      client,
      standaloneMergeStrategy: "squash_with_check_mirror",
    });

    const preflightConflict = await gitSquash.preflightBranchProtection({
      targetBranch: "main",
      mergeMode: "standalone",
      queueAppId: null,
    });

    expect(preflightConflict).not.toBeNull();
    expect(preflightConflict!.protected).toBe(true);
    expect(preflightConflict!.enforceAdmins).toBe(true);
    expect(preflightConflict!.hasSquashMirrorConflict).toBe(true);
    expect(preflightConflict!.conflictingPinnedChecks).toHaveLength(3);
    expect(preflightConflict!.recommendedStrategy).toBe("fast_forward_train");
    expect(preflightConflict!.warnings[0]).toContain("app_id=15368 [GitHub Actions]");
    expect(preflightConflict!.warnings[0]).toContain("fast_forward_train");

    // When strategy is fast_forward_train (or app_id matches queueAppId), no conflict exists
    const noConflict = evaluateBranchProtectionPreflight(preflightConflict!, {
      mergeMode: "standalone",
      standaloneMergeStrategy: "fast_forward_train",
      queueAppId: null,
    });
    expect(noConflict.hasSquashMirrorConflict).toBe(false);
    expect(noConflict.warnings).toHaveLength(0);

    const matchingApp = evaluateBranchProtectionPreflight(
      {
        protected: true,
        enforceAdmins: true,
        strict: true,
        checks: [{ context: "ci/queue-gate", appId: 98765, source: "branch_protection" }],
      },
      {
        mergeMode: "standalone",
        standaloneMergeStrategy: "squash_with_check_mirror",
        queueAppId: 98765,
      },
    );
    expect(matchingApp.hasSquashMirrorConflict).toBe(false);
  });
});

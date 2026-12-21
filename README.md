# adaptive-batch-merge-queue

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](./package.json)
[![TypeScript Strict](https://img.shields.io/badge/TypeScript-5.6%20strict-3178c6.svg)](./tsconfig.json)

A dependency-free core TypeScript merge-queue engine engineered for high-throughput repositories opening **100+ pull requests per day**.

Instead of serializing rebases and full CI runs one PR at a time, **`adaptive-batch-merge-queue`** verifies speculative batches (`6 → 3 → 2 → 1` adaptive bisection), skips redundant test runs when the combined **Git tree SHA** has already passed, cancels stale runs automatically, isolates poisoned commits for automated agent repair, and supports both **`standalone`** merges and **`hybrid`** handoff to **GitHub Enterprise Native Merge Queue (`merge_group`)**.

---

## Architecture

```mermaid
flowchart TD
  Webhook["Incoming Events<br/>(ci_pass, review_approved, pr_updated, base_updated)"] --> Guard["Check-Name Guard &<br/>Single-Writer PR Lease"]
  Guard --> Planner["Readiness Gate & Priority/FIFO Planner<br/>(standard vs human_only policy)"]
  Planner --> Branch["Build Ephemeral Integration Branch<br/>(drops integration-conflicting PRs to WAITING)"]
  Branch --> Cache{"Identical Git Tree SHA<br/>Cache Lookup"}
  Cache -- "HIT (passed & within TTL)" --> Outcome
  Cache -- "MISS" --> BatchCI["Trigger Batch CI Run"]
  BatchCI -- "Passed" --> RecordCache["Record Passed Tree SHA"] --> Outcome
  BatchCI -- "Flaky (within budget)" --> FlakyRetry["Re-enqueue Once<br/>(flakyRetries++)"]
  BatchCI -- "Failed (N > 1)" --> Bisect["Adaptive Bisection (6 → 3 → 2 → 1)<br/>+1000 Priority Boost & Sibling-Pass Inference"]
  Bisect --> Branch
  BatchCI -- "Failed / Inferred (N = 1)" --> Breaker{"Circuit Breaker<br/>(retryCount <= maxRetriesPerPr?)"}
  Breaker -- "Yes" --> Quarantine["QUARANTINED<br/>Dispatch RepairHandoffPayload"]
  Breaker -- "No (Budget Exhausted)" --> Escalate["ESCALATED<br/>Human Intervention Required"]
  Outcome{"mergeMode"} -- "standalone" --> DirectMerge["git.mergeBatch() → MERGED"]
  Outcome -- "hybrid" --> NativeMQ["GraphQL enqueuePullRequest → MERGING_NATIVE<br/>GitHub Native Merge Queue (merge_group)"]
```

---

## Key Capabilities

- **Zero Runtime Dependencies**: Pure async TypeScript (`ES2022` / `NodeNext`) using Node's built-in `node:crypto` and standard `fetch`.
- **Adaptive Bisection + Sibling-Pass Inference**: Splits failing batches `6 → [3, 3] → [2, 1] → [1, 1]`. When a 2-PR batch fails deterministically and the 1-PR left half passes on the same `baseSha`, the right PR is immediately quarantined without burning an extra CI run—while still isolating **multiple** poisoned PRs when left also fails.
- **Identical Git Tree SHA CI Reuse**: Hashes `(targetBranch, combinedTreeSha, envFingerprint)` with `SHA-256` so pure rebases, comment edits, or Native Merge Queue re-verifications with identical file trees skip redundant test execution. Never caches `failed`, `cancelled`, or `flaky` runs.
- **Check-Name Collision Fail-Fast Guard**: Rejects configurations where any `manualWorkflowJobNames` entry collides (case/whitespace-insensitively) with `requiredCheckNames`, preventing `workflow_dispatch` jobs from accidentally satisfying branch protection.
- **Strict `human_only` Approval Gate**: Blocks bot-only approvals on customer-facing repositories even when all status checks pass, and immediately cancels in-flight batches if a human reviewer revokes approval.
- **Honest Operational Telemetry**: Tracks `autoRecoveredCount` (flaky retries and quarantined PRs repaired automatically) strictly separately from `humanInterventionCount` (escalations).

---

## Quickstart

```bash
npm install
npm run typecheck
npm test
npm run build
npm run demo
```

### Programmatic Usage

```ts
import {
  ControllableClock,
  InMemoryCiProvider,
  InMemoryGitProvider,
  InMemoryNotifier,
  InMemoryRepairDispatcher,
  InMemoryStateStore,
  QueueEngine,
  createQueueConfig,
} from "adaptive-batch-merge-queue";

const clock = new ControllableClock();
const git = new InMemoryGitProvider("main", "base-sha-0001");
const ci = new InMemoryCiProvider(() => ({
  status: "passed",
  failedCheckNames: [],
  durationMs: 180_000,
}));

const engine = new QueueEngine({
  config: createQueueConfig({
    targetBranch: "main",
    maxBatchSize: 6,
    mergeMode: "standalone", // or "hybrid"
    approvalPolicy: "human_only",
    requiredCheckNames: ["ci/merge-group-verify"],
    manualWorkflowJobNames: ["manual/debug-check-do-not-protect"],
  }),
  envFingerprint: "node22-lockfile-sha",
  git,
  ci,
  store: new InMemoryStateStore(clock.now),
  repair: new InMemoryRepairDispatcher(),
  notifier: new InMemoryNotifier(),
  clock: clock.now,
});
```

---

## Standalone vs. Hybrid Mode (`merge_group`)

| Mode | How Passing Batches Land | Best For |
| :--- | :--- | :--- |
| **`standalone`** | Engine calls `git.mergeBatch(targetBranch, batch)` directly and transitions PRs to `MERGED`, then deletes the ephemeral integration branch. | Self-hosted Git servers, internal repos without GitHub Enterprise Native Merge Queue, or single-queue setups. |
| **`hybrid`** | Engine pre-batches, bisects, and records tree-cache hits, then calls `git.enqueueNativeMergeQueue(prIds)` (`GraphQL enqueuePullRequest`, state `MERGING_NATIVE`). GitHub's native Merge Queue runs [`examples/hybrid-workflow.yml`](./examples/hybrid-workflow.yml) on `merge_group` (hitting the exact tree cache in seconds) and performs the authoritative protected merge (`confirmNativeMerge()`). | GitHub Enterprise orgs requiring native ruleset enforcement, hardware-key/OIDC commit signing, and immutable GitHub audit logs. |

See:
- [`examples/config.example.json`](./examples/config.example.json) — Reference hybrid + `human_only` queue configuration
- [`examples/hybrid-workflow.yml`](./examples/hybrid-workflow.yml) — Ready-to-copy GitHub Actions `merge_group` workflow with tree-SHA cache marker and isolated manual job naming
- [`examples/demo-simulation.ts`](./examples/demo-simulation.ts) — Executable 12-PR simulation (10 healthy, 1 broken auto-repaired, 1 flaky auto-retried)
- [`docs/INTEGRATION.md`](./docs/INTEGRATION.md) — Least-privilege 2-GitHub-App setup, `human_only` Rulesets, and AI agent repair dispatchers (Claude Code, Codex, Antigravity, custom orchestrators)

---

## License

Released under the [MIT License](./LICENSE).

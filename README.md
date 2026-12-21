# adaptive-batch-merge-queue

[![CI](https://github.com/rannte85/adaptive-batch-merge-queue/actions/workflows/ci.yml/badge.svg)](https://github.com/rannte85/adaptive-batch-merge-queue/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.5](https://img.shields.io/badge/node-%3E%3D22.5.0-brightgreen.svg)](./package.json)
[![Zero Runtime Dependencies](https://img.shields.io/badge/dependencies-0-success.svg)](./package.json)
[![TypeScript Strict](https://img.shields.io/badge/TypeScript-5.7%20strict-3178c6.svg)](./tsconfig.json)

A **zero-runtime-dependency** TypeScript merge-queue engine and CLI (`mq`) engineered for high-throughput repositories opening **100+ pull requests per day**.

Instead of serializing rebases and full CI runs one PR at a time, **`adaptive-batch-merge-queue`** verifies speculative batches (`6 → 3 → 2 → 1` adaptive bisection), skips redundant test runs when the combined **Git tree SHA** has already passed, persists state in Node's built-in **`node:sqlite`**, cancels stale runs automatically, isolates poisoned commits for automated agent repair, and supports both **`standalone`** merges (including strict branch-protection Check-Run Mirroring & Fast-Forward Train strategies) and **`hybrid`** handoff to **GitHub Enterprise Native Merge Queue (`merge_group`)**.

---

## Architecture

```mermaid
flowchart TD
  Webhook["Incoming Events / CLI Poll<br/>(ci_pass, review_approved, pr_updated, base_updated)"] --> Guard["Check-Name Guard &<br/>SQLite Single-Writer PR Lease"]
  Guard --> Planner["Readiness Gate & Priority/FIFO Planner<br/>(standard vs human_only policy)"]
  Planner --> Branch["Build Ephemeral Integration Branch (mq/tmp-batch-*)<br/>(isolates 409 conflicting PRs to WAITING)"]
  Branch --> Cache{"Identical Git Tree SHA<br/>SQLite Cache Lookup"}
  Cache -- "HIT (passed & within TTL)" --> Outcome
  Cache -- "MISS" --> BatchCI["GitHubActionsCiProvider<br/>(push or workflow_dispatch)"]
  BatchCI -- "Passed" --> RecordCache["Record Passed Tree SHA"] --> Outcome
  BatchCI -- "Flaky (within budget)" --> FlakyRetry["Pinned Batch Retry Once<br/>(flakyRetries++)"]
  BatchCI -- "Failed (N > 1)" --> Bisect["Adaptive Bisection (6 → 3 → 2 → 1)<br/>+1000 Priority Boost & Sibling-Pass Inference"]
  Bisect --> Branch
  BatchCI -- "Failed / Inferred (N = 1)" --> Breaker{"Circuit Breaker<br/>(retryCount <= maxRetriesPerPr?)"}
  Breaker -- "Yes" --> Quarantine["QUARANTINED<br/>Dispatch RepairHandoffPayload"]
  Breaker -- "No (Budget Exhausted)" --> Escalate["ESCALATED<br/>Human Intervention Required"]
  Outcome{"mergeMode"} -- "standalone" --> Standalone["squash_with_check_mirror OR<br/>fast_forward_train → MERGED"]
  Outcome -- "hybrid" --> NativeMQ["GraphQL enqueuePullRequest → MERGING_NATIVE<br/>GitHub Native Merge Queue (merge_group)"]
```

---

## Key Capabilities

- **Zero Runtime Dependencies**: Built exclusively on Node 22+ built-ins (`node:crypto`, `node:sqlite`, `node:util`, and global `fetch`).
- **Crash-Safe SQLite Persistence (`SqliteStateStore`)**: Persists PR states, active batches, identical-tree SHA cache, single-writer PR locks, metrics, and **in-flight bisection / sibling-inference state** across process restarts and cron runs.
- **Branch-Protection SHA Mismatch Solutions (`standalone` mode)**:
  - **`squash_with_check_mirror` (default)**: Mirrors verified batch check runs onto each constituent PR's `head.sha` via GitHub App Check Runs API (with Commit Status fallback) before calling `PUT /pulls/{n}/merge`, and automatically recovers from `strict: true` HTTP `405` out-of-date branch rejections via `update-branch` + check re-mirroring.
  - **`fast_forward_train`**: Atomically fast-forwards `refs/heads/main` (`force: false`) to the check-verified `mq/tmp-batch-*` commit SHA, closing all constituent PRs as Merged in a single ref update.
- **Adaptive Bisection + Sibling-Pass Inference**: Splits failing batches `6 → [3, 3] → [2, 1] → [1, 1]`. When a 2-PR batch fails deterministically and its 1-PR left half passes on the same `baseSha`, the right PR is quarantined immediately with **zero solo CI run**—while still isolating **multiple** poisoned PRs when left also fails.
- **Read-Only `--dry-run` CLI**: `mq tick --repo owner/repo --dry-run` inspects live GitHub PRs, checks, reviews, and commit trees while enforcing a transport-level HTTP guard that blocks all non-`GET` requests.

---

## Quickstart & CLI Usage

### Install from GitHub or Run Locally

```bash
# Install directly into any repository via Git URL (auto-builds dist/ via prepare)
npm install --save-dev github:rannte85/adaptive-batch-merge-queue
./node_modules/.bin/mq --help

# Or clone and verify locally
npm install
npm run typecheck
npm test
npm run build
npm run demo
```

### CLI (`bin/mq.js`)

```bash
# 1. Safe read-only dry-run against a live GitHub repository (0 mutating API calls)
GITHUB_TOKEN="$(gh auth token)" node ./bin/mq.js tick \
  --repo owner/repo \
  --branch main \
  --required-checks "test,release-gate-tests,mobile-tests" \
  --dry-run

# 2. Single persistent cron tick (standalone mode with check mirroring + squash merge)
node ./bin/mq.js tick \
  --repo owner/repo \
  --config ./examples/config.example.json \
  --db ./.mq-state.sqlite \
  --mode standalone \
  --strategy squash_with_check_mirror \
  --label mq:ready

# 3. Continuous daemon loop + status inspection
node ./bin/mq.js daemon --repo owner/repo --db ./.mq-state.sqlite --interval-ms 30000
node ./bin/mq.js status --db ./.mq-state.sqlite
```

---

## Standalone vs. Hybrid Mode (`merge_group`)

| Mode | Supported GitHub Plans | How Passing Batches Land |
| :--- | :--- | :--- |
| **`standalone`** | Personal (`User`) repos & Organization repos | Verifies `mq/tmp-batch-*`, then lands PRs via `squash_with_check_mirror` (Squash/Merge/Rebase API + Check-Run mirroring) or `fast_forward_train` (`PATCH /git/refs/heads/main`, `force: false`). |
| **`hybrid`** | GitHub Organization public repos & GitHub Enterprise Cloud | Pre-batches, bisects, and records tree-cache hits, then calls GraphQL `enqueuePullRequest` (`MERGING_NATIVE`) so GitHub's native Merge Queue runs [`examples/hybrid-workflow.yml`](./examples/hybrid-workflow.yml) on `merge_group` and executes the final merge. |

See [`docs/INTEGRATION.md`](./docs/INTEGRATION.md) for the complete 2-GitHub-App permission table, branch protection SHA mismatch architecture, `human_only` Rulesets, and AI repair dispatchers (Claude Code, Codex, Antigravity, and custom orchestrators).

---

## License

Released under the [MIT License](./LICENSE).

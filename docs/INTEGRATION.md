# Integration Guide: GitHub Apps, Branch Protection SHA Alignment & AI Coding Agents

This guide covers production deployment of `adaptive-batch-merge-queue` (`v0.2+`) across **GitHub Enterprise Organization repositories** (`hybrid` or `standalone`) and **User / non-Enterprise repositories** (`standalone`), alongside AI coding agents (**Claude Code**, **Codex**, **Antigravity**, or custom task orchestrators).

---

## 1. Two-Role GitHub App Architecture (No "God Tokens")

Never run the merge queue or repair workers under a single all-powerful classic PAT. Separate permissions across **two dedicated GitHub Apps**:

| GitHub App / Role | Repository Permissions (Least Privilege) | Subscribed Webhook Events | Responsibility Boundary |
| :--- | :--- | :--- | :--- |
| **1. Queue Engine App**<br/>*(Merge-Queue Runtime)* | • `Contents`: **Read & write** *(ephemeral `mq/*` batch branches, fast-forward or PR merge)*<br/>• `Pull requests`: **Read & write** *(read PRs/reviews, `PUT /pulls/{n}/merge`, `update-branch`, GraphQL `enqueuePullRequest`)*<br/>• `Checks`: **Read & write** *(read check suites + mirror verified batch Check Runs onto PR `head.sha` in `standalone` mode; Read-only suffices if only using `hybrid`)*<br/>• `Commit statuses`: **Read & write** *(optional fallback when mirroring classic status contexts)*<br/>• `Actions`: **Read & write** *(trigger & cancel stale batch CI runs)*<br/>• `Metadata`: **Read-only** | `pull_request`<br/>`pull_request_review`<br/>`check_suite`<br/>`check_run`<br/>`workflow_run`<br/>`merge_group` | Evaluates readiness, assembles `mq/tmp-batch-*` branches, bisects failures, mirrors verified batch check runs, and lands verified PRs. |
| **2. Repair / Agent App**<br/>*(Optional — AI Repair Workers)* | • `Contents`: **Read & write** *(feature `headBranch` pushes ONLY — blocked from `main` via Ruleset)*<br/>• `Pull requests`: **Read & write** *(push repair commits & post diagnosis notes)*<br/>• `Issues`: **Read & write** *(manage `mq:quarantined` labels / escalation comments)*<br/>• `Metadata`: **Read-only** | `issues`<br/>`issue_comment`<br/>`pull_request` | Checks out quarantined PR feature branches, fixes failing checks, and pushes new commits. **Cannot approve PRs, mirror required checks, or merge.** |

---

## 2. Solving the `standalone` Branch-Protection SHA Mismatch (`HTTP 405`)

### Why the Mismatch Happens

When `main` enforces **Required Status Checks** + **`Include administrators` (`enforce_admins: true`)**, GitHub's Pull Request Merge API (`PUT /repos/{owner}/{repo}/pulls/{number}/merge`) checks whether the required status checks are green **on the individual PR's `head.sha`**.

If CI only ran on the combined speculative batch branch `mq/tmp-batch-*` (whose commit SHA is `batchHeadSha != pr.headSha`), calling `PUT /pulls/{number}/merge` directly will be rejected by GitHub with **`HTTP 405 Method Not Allowed (Required status check is expected)`**—and if `Require branches to be up to date before merging` (`strict: true`) is also enabled, merging PR #1 advances `main` and causes PR #2 in the same batch to hit **`HTTP 405 (Head branch is out of date)`**.

`GitHubHybridGitProvider` implements **two production strategies** to solve this cleanly:

### Strategy A: `squash_with_check_mirror` (Default — Preserves Per-PR Squash Commits)

1. **Batch Verification**: `mq/tmp-batch-*` combines `[PR #1, PR #2, ...]` atop `main` and passes `GitHubActionsCiProvider` (or hits an identical-tree `SqliteStateStore` cache entry).
2. **Check-Run Mirroring onto `pr.headSha`**: Before calling `PUT /pulls/{number}/merge`, `FetchGitHubClient.mirrorChecksToCommit()` posts a completed `"success"` Check Run (`POST /repos/{owner}/{repo}/check-runs`) for each `batchRequiredChecks` entry onto `pr.headSha`, recording the exact `batchId`, `integrationBranch`, and `combinedTreeSha` in the check output summary.
   - **CRITICAL — Pinned `app_id` Detection (e.g. GitHub Actions `app_id = 15368`)**:
     If your Branch Protection or Ruleset pins a required check specifically to **GitHub Actions (`app_id = 15368`)** rather than **"Any source"** (`app_id = null`) or your **Queue Engine App**, GitHub rejects *both* `POST /statuses/{sha}` fallbacks (`app_id = null`) and Check Runs created by any other GitHub App ID (`app_id != 15368`), returning **`HTTP 405`** on `PUT /pulls/{number}/merge`.
     `mq tick` / `GitHubHybridGitProvider.preflightBranchProtection()` automatically queries `/branches/{branch}/protection` and `/rules/branches/{branch}` before running, detects pinned `app_id` conflicts, and prints an actionable `[mq:preflight:WARN]` warning recommending either:
     1) Switching `--strategy fast_forward_train` (so `mq/tmp-batch-*`, where GitHub Actions `app_id = 15368` ran directly, is fast-forwarded onto `main`), **or**
     2) Changing the required check's expected source in GitHub Branch Protection / Rulesets to **"Any source"** (`app_id = null`) or your **Queue Engine App**.
3. **Automatic `strict: true` (`405`) Recovery**: When `strict: true` rejects PR #2+ after PR #1 advances `main`, `GitHubHybridGitProvider` automatically calls `PUT /pulls/{number}/update-branch`, mirrors the verified batch check onto the newly rebased/updated `head.sha` (whose combined tree with PR #1 was already verified in `mq/tmp-batch-*`), and completes the Squash merge.

### Separating `entryRequiredChecks` from `batchRequiredChecks` (Skip Per-PR Heavy E2E)

To eliminate duplicate CI spend completely—running lightweight lint (or zero CI) on individual PR pushes and running heavy test suites **once per batch** on `mq/tmp-batch-*`—split `entryRequiredChecks` and `batchRequiredChecks` in `QueueConfig` (or via `--entry-checks` and `--batch-checks` CLI flags):

```json
{
  "targetBranch": "main",
  "entryRequiredChecks": [],
  "batchRequiredChecks": ["test", "release-gate-tests", "mobile-tests"],
  "requiredCheckNames": ["test", "release-gate-tests", "mobile-tests"]
}
```

- **`entryRequiredChecks`**: Evaluated on `pr.headSha` before a PR enters `ENQUEUED`. Pass `[]` (CLI: `--entry-checks ""`) to allow non-draft PRs into the queue without waiting for per-PR CI, or `["ci/lint"]` for a fast syntax gate. When omitted, falls back to `requiredCheckNames`.
- **`batchRequiredChecks`**: Evaluated by `GitHubActionsCiProvider` on `mq/tmp-batch-*` (and mirrored onto `pr.headSha` under `squash_with_check_mirror`). When omitted, falls back to `requiredCheckNames`.

### Strategy B: `fast_forward_train` (Zero Check Mirroring — Single Atomic Ref Fast-Forward)

1. Enable CI workflows on `mq/**` branches (`on: push: branches: [main, "mq/**"]`).
2. `mq/tmp-batch-*` merges each verified PR atop `main`'s exact `baseSha`, producing tip commit `batchHeadSha` where **authentic GitHub Actions Check Runs** execute directly on `batchHeadSha`.
3. `GitHubHybridGitProvider` (`standaloneMergeStrategy: "fast_forward_train"`) calls:
   ```http
   PATCH /repos/{owner}/{repo}/git/refs/heads/main
   { "sha": "<batchHeadSha>", "force": false }
   ```
4. Because `batchHeadSha` is a fast-forward descendant of `main` (`force: false` prevents non-fast-forward overwrites if `main` moved) and already carries authentic green Check Runs, GitHub atomically advances `main` and marks **all constituent PRs as `Merged`** in one step.
   - *Note*: `fast_forward_train` produces merge commits on `main` (incompatible with `Require linear history`) and requires granting the **Queue Engine App** permission to push fast-forward merges to `main` in your Ruleset. Use `squash_with_check_mirror` if your repository mandates linear Squash history.

---

## 3. Coexisting with Existing Autonomous Pipelines (Opt-In `--label mq:ready`)

If an existing orchestrator already creates and monitors PRs on the same repository, prevent dual-merge races by separating duties:

1. **Orchestrator**: Creates PR, runs initial review/preflight, and instead of calling `gh pr merge`, applies label **`mq:ready`** (plus optional `mq:priority-high`).
2. **Merge Queue (`mq tick --label mq:ready`)**: Only ingests PRs carrying `mq:ready`, batches them onto `mq/tmp-batch-*` (dramatically cutting self-hosted runner queue time when 1–2 runners serve multiple concurrent PRs), bisects any cross-PR breakage, and performs the sole authoritative merge onto `main`.

---

## 4. Webhook Signature Verification & Event Mapping

Always verify GitHub's `X-Hub-Signature-256` header using constant-time HMAC comparison before forwarding events into `QueueEngine.onEvent()`:

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyGitHubWebhook(rawBody: Buffer, signatureHeader: string | undefined, secret: string): boolean {
  if (!signatureHeader?.startsWith("sha256=")) {
    return false;
  }
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`, "utf8");
  const actual = Buffer.from(signatureHeader, "utf8");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
```

---

## 5. Mandatory `main` Ruleset & `human_only` Checklist

For customer-facing repositories (`approvalPolicy: "human_only"`):

- [x] **Require a pull request before merging** (block direct feature pushes).
- [x] **Require review from Code Owners** (`1+` human reviewer; exclude all bots/Apps from approval bypass).
- [x] **Dismiss stale pull request approvals when new commits are pushed**.
- [x] **Require status checks to pass**: protect `ci/merge-group-verify` (and never share that name with `workflow_dispatch` jobs—enforced at startup by `validateCheckNames()`).
- [x] **Workflow trigger alignment**: ensure CI runs on `mq/**` branches (`standalone`) or `merge_group` (`hybrid`, see [`examples/hybrid-workflow.yml`](../examples/hybrid-workflow.yml)).

---

## 6. Plugging In AI Coding Agents via `RepairDispatcher`

When bisection isolates a broken PR within its retry budget, the PR enters `QUARANTINED` and dispatches a `RepairHandoffPayload` (`schemaVersion: "1.0"`):

1. **Pattern 1 — GitHub Label + PR Comment (`mq:quarantined`)**: Zero extra infra; watching **Claude Code**, **Codex**, or **Antigravity** workflows read the JSON block, push a fix to `headBranch`, and trigger `pr_updated`.
2. **Pattern 2 — HMAC-Signed HTTP Webhook (`WebhookRepairDispatcher`)**: Sends `POST` signed with `X-MQ-Signature-256` (`sha256=<hex>`) to your task manager.
3. **Pattern 3 — Local CLI Command Runner (`stdin` JSON)**: Spawns `claude -p` or `codex exec` inside an isolated worktree checked out to `payload.headBranch`.

> **Golden Rule**: Repair agents MUST push commits exclusively to `payload.headBranch` and never merge branches or mutate SQLite queue state directly.

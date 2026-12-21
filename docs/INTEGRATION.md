# Integration Guide: GitHub Apps, Branch Rulesets & AI Coding Agents

This guide covers production deployment of `adaptive-batch-merge-queue` with **GitHub / GitHub Enterprise** and existing AI coding agents (**Claude Code**, **Codex**, **Antigravity**, or custom task orchestrators) using least-privilege credentials.

---

## 1. Two-Role GitHub App Architecture (No "God Tokens")

Never run the merge queue or repair agents with a personal access token (classic PAT) or a single over-privileged token. Split responsibilities across **two distinct GitHub Apps**:

| GitHub App / Role | Repository Permissions (Least Privilege) | Subscribed Webhook Events | Responsibility Boundary |
| :--- | :--- | :--- | :--- |
| **1. Queue Engine App**<br/>*(Merge-Queue Runtime)* | • `Contents`: **Read & write** *(ephemeral `mq/*` batch branches & standalone merge)*<br/>• `Pull requests`: **Read & write** *(read PR metadata, GraphQL `enqueuePullRequest`, status comments)*<br/>• `Checks`: **Read-only** *(verify required check suites)*<br/>• `Actions`: **Read & write** *(trigger & cancel stale batch CI runs)*<br/>• `Metadata`: **Read-only** | `pull_request`<br/>`pull_request_review`<br/>`check_suite`<br/>`check_run`<br/>`workflow_run`<br/>`merge_group` | Evaluates readiness, builds ephemeral integration branches, bisects failures, cancels stale CI, and enqueues verified PRs into GitHub Native Merge Queue. |
| **2. Repair / Agent App**<br/>*(Optional — AI Repair Workers)* | • `Contents`: **Read & write** *(feature `headBranch` pushes ONLY — blocked from `main` via Ruleset)*<br/>• `Pull requests`: **Read & write** *(push repair commits & post diagnosis notes)*<br/>• `Issues`: **Read & write** *(update labels / escalation threads)*<br/>• `Metadata`: **Read-only** | `issues`<br/>`issue_comment`<br/>`pull_request` | Checks out quarantined PR feature branches, fixes failing checks, and pushes new commits. **Cannot approve PRs, bypass rulesets, or merge.** |

### Step-by-Step GitHub App Setup

1. Navigate to **GitHub Organization Settings → Developer settings → GitHub Apps → New GitHub App**.
2. Create the **Queue Engine App** with the permissions and webhook events listed in Row 1 above, and configure a strong random **Webhook Secret**.
3. Create the **Repair / Agent App** (if using automated repair) with the permissions in Row 2 above. Do **not** grant `Administration` or Ruleset bypass permissions to either App in `hybrid` mode.
4. Install both Apps only on the target repositories that opt into the queue.
5. Mint short-lived installation tokens on demand (`POST /app/installations/{installation_id}/access_tokens`) via `FetchGitHubClient({ getInstallationToken })`.

---

## 2. Webhook Event Verification & Mapping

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

| GitHub Webhook Payload | `QueueEngine` Call |
| :--- | :--- |
| `check_suite.completed` (`conclusion === "success"`) | `engine.onEvent({ type: "ci_pass", prId, headSha, treeSha })` |
| `pull_request_review.submitted` (`state === "approved"`) | `engine.onEvent({ type: "review_approved", prId, isHuman: review.user.type === "User" })` |
| `pull_request_review.dismissed` / `changes_requested` | `engine.onEvent({ type: "review_revoked", prId, isHuman: review.user.type === "User" })` |
| `pull_request.synchronize` | `engine.onEvent({ type: "pr_updated", prId, headSha, treeSha })` |
| `push` on `refs/heads/main` | `engine.onEvent({ type: "base_updated", targetBranch: "main", newBaseSha })` |
| `pull_request.closed` (`merged === true`, in `hybrid` mode) | `engine.confirmNativeMerge(prId)` |
| `merge_group.destroyed` (`reason === "ci_failure"` / evicted) | `engine.evictFromNativeMerge(prId, reason, true)` |

---

## 3. Mandatory `main` Ruleset & `human_only` Checklist

For production and customer-facing repositories (`approvalPolicy: "human_only"`), enforce these repository Ruleset settings on `main`:

- [x] **Require a pull request before merging** (block direct pushes for all users and Apps).
- [x] **Require review from Code Owners** (`1+` human reviewer from a designated human team; exclude all bot accounts and GitHub Apps from the bypass list).
- [x] **Dismiss stale pull request approvals when new commits are pushed** (ensures any commit pushed by the Repair App re-verifies human review or policy rules).
- [x] **Require status checks to pass**: protect **`ci/merge-group-verify`** (and never reuse that job name on `workflow_dispatch` diagnostic jobs—enforced at startup by `validateCheckNames()`).
- [x] **Require merge queue** *(for `mergeMode: "hybrid"`)*: enable `merge_group` webhook triggers and pair with [`examples/hybrid-workflow.yml`](../examples/hybrid-workflow.yml) for instant identical-tree cache hits.

---

## 4. Plugging In AI Coding Agents via `RepairDispatcher`

Core never embeds vendor LLM SDKs. When adaptive bisection isolates a single broken PR within its retry budget (`retryCount <= maxRetriesPerPr`), the PR transitions to `QUARANTINED` and emits a standardized **`RepairHandoffPayload`**:

```json
{
  "schemaVersion": "1.0",
  "prId": "pr-05",
  "prNumber": 5,
  "headBranch": "feat/change-05",
  "baseSha": "a1b2c3d4e5f6",
  "failedCheckNames": ["ci/merge-group-verify"],
  "bisectionParentBatchId": "batch-3",
  "attempt": 1,
  "maxRetries": 2,
  "instructionSummary": "Isolated from batch batch-3; fix failing checks (ci/merge-group-verify) on feat/change-05 only without merging or mutating target branch"
}
```

### Pattern 1: GitHub Label + Structured PR Comment (Zero Extra Infrastructure)

Apply label `mq:quarantined` and post the `RepairHandoffPayload` fenced JSON block on the PR. Any watching GitHub Action or agent workflow (**Claude Code**, **Codex**, or **Antigravity**) picks up labeled PRs, pushes a fix commit to `headBranch`, and removes `mq:quarantined`. The resulting `pull_request.synchronize` webhook fires `pr_updated` and re-enters the PR cleanly.

```ts
import { buildRepairHandoffPayload, type GitProvider, type RepairDispatcher } from "adaptive-batch-merge-queue";

export class LabelCommentRepairDispatcher implements RepairDispatcher {
  constructor(
    private readonly git: GitProvider,
    private readonly postGitHubLabelAndComment: (prNumber: number, label: string, markdown: string) => Promise<void>,
    private readonly maxRetries: number,
  ) {}

  public async dispatchRepair(prId: string, _reason: string, failedChecks: string[]): Promise<void> {
    const pr = await this.git.getPullRequest(prId);
    const payload = buildRepairHandoffPayload({
      pr,
      failedCheckNames: failedChecks,
      attempt: 1,
      maxRetries: this.maxRetries,
    });
    const body = [
      "### Merge Queue Quarantine Handoff",
      "Automated bisection isolated a check failure on this branch.",
      "```json",
      JSON.stringify(payload, null, 2),
      "```",
    ].join("\n");
    await this.postGitHubLabelAndComment(pr.number, "mq:quarantined", body);
  }
}
```

### Pattern 2: HMAC-Signed Webhook HTTP Dispatcher (Existing Task Orchestrators)

Use the built-in `WebhookRepairDispatcher`, which signs the JSON payload with `HMAC-SHA256` in the `X-MQ-Signature-256` header (`sha256=<hex>`):

```ts
import { WebhookRepairDispatcher, buildRepairHandoffPayload } from "adaptive-batch-merge-queue";

const repair = new WebhookRepairDispatcher({
  webhookUrl: "https://orchestrator.internal.example/api/mq-repair",
  hmacSecret: process.env.MQ_WEBHOOK_SECRET!,
  resolvePayloadContext: async (prId, failedChecks) => {
    const pr = await git.getPullRequest(prId);
    const state = await store.getState(prId);
    return buildRepairHandoffPayload({
      pr,
      failedCheckNames: failedChecks,
      attempt: state?.retryCount ?? 1,
      maxRetries: config.maxRetriesPerPr,
    });
  },
});
```

### Pattern 3: CLI Command Dispatcher (Local Runners for Claude Code / Codex / Antigravity)

Invoke a local headless agent CLI in an isolated git worktree checked out to `payload.headBranch`, passing `RepairHandoffPayload` over `stdin`:

```ts
import { spawn } from "node:child_process";
import type { RepairDispatcher, RepairHandoffPayload } from "adaptive-batch-merge-queue";

export class CliRepairDispatcher implements RepairDispatcher {
  constructor(
    private readonly command: string,
    private readonly args: readonly string[],
    private readonly buildPayload: (prId: string, failedChecks: string[]) => Promise<RepairHandoffPayload>,
  ) {}

  public async dispatchRepair(prId: string, _reason: string, failedChecks: string[]): Promise<void> {
    const payload = await this.buildPayload(prId, failedChecks);
    await new Promise<void>((resolve, reject) => {
      // Examples:
      //   Claude Code: command="claude", args=["-p", "Read RepairHandoffPayload JSON from stdin, fix failing checks on headBranch, run tests, and push to headBranch ONLY."]
      //   Codex CLI:   command="codex",  args=["exec", "Fix quarantined PR described on stdin; push only to headBranch; never merge."]
      const child = spawn(this.command, [...this.args], { stdio: ["pipe", "inherit", "inherit"] });
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0 ? resolve() : reject(new Error(`Repair CLI exited with code ${String(code)}`)),
      );
      child.stdin.end(JSON.stringify(payload));
    });
  }
}
```

> **Golden Rule for All AI Repair Agents**: Repair workers MUST push commits exclusively to `payload.headBranch`. They must never merge branches, dismiss reviews, or mutate queue database state directly.

import type { Batch, CiResult, CiStatus } from "../types.js";
import type { CiProvider } from "./interfaces.js";

export class CiPendingError extends Error {
  constructor(public readonly runId: string, reason: string) {
    super(`CI run ${runId} is still pending: ${reason}`);
    this.name = "CiPendingError";
  }
}

export interface GitHubActionsCiProviderOptions {
  owner: string;
  repo: string;
  getInstallationToken: () => Promise<string>;
  apiBaseUrl?: string | undefined;
  triggerMode?: "push" | "workflow_dispatch" | undefined;
  workflowId?: string | undefined;
  workflowInputs?: Record<string, string> | undefined;
  requiredCheckNames?: readonly string[] | undefined;
  flakyCheckNames?: readonly string[] | undefined;
  fetchImpl?: typeof fetch | undefined;
}

interface CheckRunItem {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at?: string | null;
  completed_at?: string | null;
}

interface WorkflowRunItem {
  id: number;
  status: string;
  conclusion: string | null;
}

/**
 * Production `CiProvider` for GitHub Actions & Check Suites using standard `fetch`.
 * Supports both push-triggered batch branches (`on: push: branches: ["mq/**"]`)
 * and explicit `workflow_dispatch` invocations.
 */
export class GitHubActionsCiProvider implements CiProvider {
  private readonly owner: string;
  private readonly repo: string;
  private readonly getInstallationToken: () => Promise<string>;
  private readonly apiBaseUrl: string;
  private readonly triggerMode: "push" | "workflow_dispatch";
  private readonly workflowId: string | undefined;
  private readonly workflowInputs: Record<string, string>;
  private readonly requiredCheckNames: readonly string[];
  private readonly flakyCheckSet: ReadonlySet<string>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GitHubActionsCiProviderOptions) {
    this.owner = options.owner;
    this.repo = options.repo;
    this.getInstallationToken = options.getInstallationToken;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.triggerMode = options.triggerMode ?? "push";
    this.workflowId = options.workflowId;
    this.workflowInputs = options.workflowInputs ?? {};
    this.requiredCheckNames = options.requiredCheckNames ?? [];
    this.flakyCheckSet = new Set(
      (options.flakyCheckNames ?? []).map((n) => n.trim().toLowerCase()),
    );
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async headers(): Promise<Record<string, string>> {
    const token = await this.getInstallationToken();
    return {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
  }

  public async triggerBatchCi(batch: Batch, envFingerprint: string): Promise<{ runId: string }> {
    const encOwner = encodeURIComponent(this.owner);
    const encRepo = encodeURIComponent(this.repo);
    const hdrs = await this.headers();

    if (this.triggerMode === "workflow_dispatch") {
      if (!this.workflowId) {
        throw new Error("workflowId is required when triggerMode is 'workflow_dispatch'");
      }
      const res = await this.fetchImpl(
        `${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/actions/workflows/${encodeURIComponent(this.workflowId)}/dispatches`,
        {
          method: "POST",
          headers: hdrs,
          body: JSON.stringify({
            ref: batch.integrationBranch,
            inputs: {
              ...this.workflowInputs,
              batch_id: batch.id,
              env_fingerprint: envFingerprint,
            },
          }),
        },
      );
      if (!res.ok) {
        throw new Error(`GitHub workflow_dispatch failed with HTTP ${String(res.status)}`);
      }
    }

    return {
      runId: `gh-branch:${batch.integrationBranch}`,
    };
  }

  private extractBranchFromRunId(runId: string): string {
    if (runId.startsWith("gh-branch:")) {
      return runId.slice("gh-branch:".length);
    }
    return runId;
  }

  public async getRunStatus(runId: string): Promise<CiResult> {
    const branch = this.extractBranchFromRunId(runId);
    const encOwner = encodeURIComponent(this.owner);
    const encRepo = encodeURIComponent(this.repo);
    const encodedRef = branch
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const hdrs = await this.headers();

    const checksRes = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/commits/${encodedRef}/check-runs?per_page=100`,
      { headers: hdrs },
    );
    if (!checksRes.ok) {
      throw new Error(`GitHub getRunStatus check-runs failed with HTTP ${String(checksRes.status)}`);
    }
    const payload = (await checksRes.json()) as { check_runs?: CheckRunItem[] };
    const checkRuns = payload.check_runs ?? [];

    if (checkRuns.length === 0) {
      throw new CiPendingError(runId, "no_check_runs_registered_yet");
    }

    // Keep latest check-run per check name
    const latestByName = new Map<string, CheckRunItem>();
    for (const cr of checkRuns) {
      const key = cr.name.trim().toLowerCase();
      const prev = latestByName.get(key);
      if (!prev || cr.id >= prev.id) {
        latestByName.set(key, cr);
      }
    }

    const targetKeys =
      this.requiredCheckNames.length > 0
        ? this.requiredCheckNames.map((n) => n.trim().toLowerCase())
        : [...latestByName.keys()];

    for (const key of targetKeys) {
      const cr = latestByName.get(key);
      if (!cr || cr.status !== "completed") {
        throw new CiPendingError(runId, `waiting_for_${key}`);
      }
    }

    let minStart = Number.POSITIVE_INFINITY;
    let maxEnd = 0;
    const failedCheckNames: string[] = [];
    let cancelledCount = 0;

    for (const key of targetKeys) {
      const cr = latestByName.get(key)!;
      if (cr.started_at) {
        const s = Date.parse(cr.started_at);
        if (!Number.isNaN(s) && s < minStart) {
          minStart = s;
        }
      }
      if (cr.completed_at) {
        const e = Date.parse(cr.completed_at);
        if (!Number.isNaN(e) && e > maxEnd) {
          maxEnd = e;
        }
      }

      const conclusion = cr.conclusion ?? "failure";
      if (conclusion === "success" || conclusion === "neutral" || conclusion === "skipped") {
        continue;
      }
      if (conclusion === "cancelled") {
        cancelledCount += 1;
      }
      failedCheckNames.push(cr.name);
    }

    const durationMs =
      minStart !== Number.POSITIVE_INFINITY && maxEnd >= minStart ? maxEnd - minStart : 0;

    if (failedCheckNames.length === 0) {
      return {
        runId,
        status: "passed",
        failedCheckNames: [],
        durationMs,
      };
    }

    if (cancelledCount === failedCheckNames.length) {
      return {
        runId,
        status: "cancelled",
        failedCheckNames: [],
        durationMs,
      };
    }

    const allFailuresMarkedFlaky =
      failedCheckNames.length > 0 &&
      failedCheckNames.every((name) => this.flakyCheckSet.has(name.trim().toLowerCase()));

    const status: CiStatus = allFailuresMarkedFlaky ? "flaky" : "failed";
    return {
      runId,
      status,
      failedCheckNames,
      durationMs,
    };
  }

  public async cancelRun(runId: string): Promise<void> {
    const branch = this.extractBranchFromRunId(runId);
    const encOwner = encodeURIComponent(this.owner);
    const encRepo = encodeURIComponent(this.repo);
    const hdrs = await this.headers();

    const runsRes = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=30`,
      { headers: hdrs },
    );
    if (!runsRes.ok) {
      throw new Error(`GitHub list workflow runs for cancel failed with HTTP ${String(runsRes.status)}`);
    }
    const data = (await runsRes.json()) as { workflow_runs?: WorkflowRunItem[] };
    const activeRuns = (data.workflow_runs ?? []).filter(
      (r) => r.status === "queued" || r.status === "in_progress" || r.status === "waiting",
    );

    for (const run of activeRuns) {
      const cancelRes = await this.fetchImpl(
        `${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/actions/runs/${String(run.id)}/cancel`,
        {
          method: "POST",
          headers: hdrs,
        },
      );
      // 409 means the workflow run already finished between list and cancel (non-fatal race)
      if (!cancelRes.ok && cancelRes.status !== 202 && cancelRes.status !== 409) {
        throw new Error(`GitHub cancel workflow run ${String(run.id)} failed with HTTP ${String(cancelRes.status)}`);
      }
    }
  }
}

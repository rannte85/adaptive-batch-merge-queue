import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { GitHubActionsCiProvider } from "./adapters/github-actions-ci.js";
import {
  FetchGitHubClient,
  GitHubHybridGitProvider,
  type PullRequestMergeMethod,
} from "./adapters/github-hybrid.js";
import type {
  CiProvider,
  GitProvider,
  IntegrationBranchOutcome,
  Notifier,
  RepairDispatcher,
} from "./adapters/interfaces.js";
import { SqliteStateStore } from "./adapters/sqlite-store.js";
import { QueueEngine } from "./engine.js";
import { evaluateReadiness } from "./planner.js";
import {
  createQueueConfig,
  resolveBatchRequiredChecks,
  resolveEntryRequiredChecks,
  type Batch,
  type CiResult,
  type PullRequest,
  type QueueConfig,
  type QueueEvent,
  type StandaloneMergeStrategy,
} from "./types.js";

export interface DryRunRecorder {
  plannedActions: string[];
  readRequests: number;
  blockedMutations: number;
}

/**
 * Wraps `fetch` so `--dry-run` strictly permits ONLY `GET` / `HEAD` requests
 * and rejects any mutating HTTP verb at the transport boundary.
 */
export function createReadOnlyFetchGuard(
  baseFetch: typeof fetch,
  recorder: DryRunRecorder,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      recorder.blockedMutations += 1;
      const url = typeof input === "string" ? input : input.toString();
      throw new Error(`[DRY-RUN GUARD] Blocked mutating HTTP ${method} request to ${url}`);
    }
    recorder.readRequests += 1;
    return baseFetch(input, init);
  }) as typeof fetch;
}

class DryRunGitProvider implements GitProvider {
  private simSeq = 0;

  constructor(
    private readonly inner: GitHubHybridGitProvider,
    private readonly recorder: DryRunRecorder,
  ) {}

  public async getPullRequest(id: string): Promise<PullRequest> {
    return this.inner.getPullRequest(id);
  }

  public async getTargetBaseSha(targetBranch: string): Promise<string> {
    return this.inner.getTargetBaseSha(targetBranch);
  }

  public async createIntegrationBranch(
    baseSha: string,
    prIds: string[],
  ): Promise<IntegrationBranchOutcome> {
    const treeParts = [baseSha];
    for (const id of prIds) {
      const pr = await this.inner.getPullRequest(id);
      if (pr.hasMergeConflict) {
        this.recorder.plannedActions.push(
          `[DRY-RUN] Detected merge conflict on ${id}; would drop to WAITING`,
        );
        return { ok: false, conflictPrId: id, reason: "merge_conflict" };
      }
      treeParts.push(pr.treeSha);
    }
    this.simSeq += 1;
    const branch = `mq/dry-run-batch-${String(this.simSeq)}`;
    const combinedTreeSha = createHash("sha256")
      .update(treeParts.join("+"), "utf8")
      .digest("hex")
      .slice(0, 40);
    this.recorder.plannedActions.push(
      `[DRY-RUN] Would create ephemeral branch "${branch}" from ${baseSha.slice(0, 10)} combining [${prIds.join(", ")}]`,
    );
    return { ok: true, branch, combinedTreeSha };
  }

  public async mergeBatch(targetBranch: string, batch: Batch): Promise<void> {
    this.recorder.plannedActions.push(
      `[DRY-RUN] Would merge verified batch ${batch.id} ([${batch.prIds.join(", ")}]) into ${targetBranch}`,
    );
  }

  public async enqueueNativeMergeQueue(prIds: string[]): Promise<void> {
    this.recorder.plannedActions.push(
      `[DRY-RUN] Would enqueue [${prIds.join(", ")}] into GitHub Native Merge Queue (merge_group)`,
    );
  }

  public async deleteBranch(branch: string): Promise<void> {
    this.recorder.plannedActions.push(`[DRY-RUN] Would delete ephemeral branch "${branch}"`);
  }
}

class DryRunCiProvider implements CiProvider {
  private runSeq = 0;

  constructor(private readonly recorder: DryRunRecorder) {}

  public async triggerBatchCi(batch: Batch, envFingerprint: string): Promise<{ runId: string }> {
    this.runSeq += 1;
    const runId = `dry-run-ci-${String(this.runSeq)}`;
    this.recorder.plannedActions.push(
      `[DRY-RUN] Would trigger batch CI (${runId}) on "${batch.integrationBranch}" (env=${envFingerprint})`,
    );
    return { runId };
  }

  public async getRunStatus(runId: string): Promise<CiResult> {
    throw new Error(`Dry-run CI ${runId} pending`);
  }

  public async cancelRun(runId: string): Promise<void> {
    this.recorder.plannedActions.push(`[DRY-RUN] Would cancel stale CI run ${runId}`);
  }
}

class ConsoleNotifier implements Notifier {
  public readonly events: QueueEvent[] = [];

  constructor(private readonly quiet: boolean) {}

  public async notify(event: QueueEvent): Promise<void> {
    this.events.push(event);
    if (!this.quiet) {
      console.log(`[mq:event] ${event.type}`, JSON.stringify(event));
    }
  }
}

class NoopRepairDispatcher implements RepairDispatcher {
  constructor(private readonly dryRunRecorder?: DryRunRecorder | undefined) {}

  public async dispatchRepair(prId: string, reason: string, failedChecks: string[]): Promise<void> {
    const msg = `Repair requested for ${prId} (reason=${reason}, checks=[${failedChecks.join(", ")}])`;
    if (this.dryRunRecorder) {
      this.dryRunRecorder.plannedActions.push(`[DRY-RUN] ${msg}`);
    } else {
      console.log(`[mq:repair] ${msg}`);
    }
  }
}

function resolveGitHubToken(allowGhCli: boolean): string {
  const envToken = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (envToken && envToken.trim().length > 0) {
    return envToken.trim();
  }
  if (allowGhCli) {
    try {
      const out = execFileSync("gh", ["auth", "token"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (out.length > 0) {
        return out;
      }
    } catch {
      // ignore
    }
  }
  throw new Error(
    "Missing GitHub authentication token. Set GITHUB_TOKEN / GH_TOKEN or pass --gh-auth.",
  );
}

function resolvePackageVersion(): string {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? "0.2.2";
  } catch {
    return "0.2.2";
  }
}

function printHelp(): void {
  console.log(`
adaptive-batch-merge-queue (mq) v${resolvePackageVersion()}

Usage:
  mq tick   --repo <owner/repo> [options]
  mq daemon --repo <owner/repo> [--interval-ms 30000] [options]
  mq status [--db <sqlite-path>] [--json]

Options:
  --repo <owner/repo>        Target GitHub repository (required for tick/daemon)
  --config <path>            Path to QueueConfig JSON file
  --db <path>                SQLite state store path (default: .mq-state.sqlite, or :memory: on --dry-run)
  --branch <name>            Target base branch (default: main)
  --mode <standalone|hybrid> Merge mode override
  --strategy <name>          Standalone merge strategy: squash_with_check_mirror | fast_forward_train
  --merge-method <method>    PR merge method: squash | merge | rebase (default: squash)
  --approval <policy>        Approval policy: standard | human_only | checks_only
  --required-checks <csv>    Fallback required check names when entry/batch checks are omitted
  --entry-checks <csv>       PR queue entry required checks (pass "" for [] to skip per-PR heavy CI)
  --batch-checks <csv>       Speculative batch (mq/tmp-batch-*) required checks
  --queue-app-id <id>        GitHub App ID of this Queue Engine (for app_id branch-protection preflight)
  --label <label>            Only ingest open PRs carrying this opt-in label (e.g. mq:ready)
  --env-fingerprint <value>  Environment / lockfile fingerprint (default: default-env)
  --api-url <url>            GitHub REST API base URL (default: https://api.github.com)
  --gh-auth                  Allow fallback to \`gh auth token\` if GITHUB_TOKEN is unset
  --dry-run                  Read-only inspection & batch simulation (0 mutating HTTP calls)
  --interval-ms <ms>         Polling interval for \`daemon\` subcommand (default: 30000)
  --json                     Emit machine-readable JSON summary
  --help                     Show this help text
`.trim());
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      repo: { type: "string" },
      config: { type: "string" },
      db: { type: "string" },
      branch: { type: "string" },
      mode: { type: "string" },
      strategy: { type: "string" },
      "merge-method": { type: "string" },
      approval: { type: "string" },
      "required-checks": { type: "string" },
      "entry-checks": { type: "string" },
      "batch-checks": { type: "string" },
      "queue-app-id": { type: "string" },
      label: { type: "string" },
      "env-fingerprint": { type: "string" },
      "api-url": { type: "string" },
      "gh-auth": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "interval-ms": { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });

  const subcommand = parsed.positionals[0] ?? "help";
  const opts = parsed.values;

  if (opts.help || subcommand === "help") {
    printHelp();
    return 0;
  }

  const dryRun = Boolean(opts["dry-run"]);
  const asJson = Boolean(opts.json);
  const dbPath = opts.db ? resolve(opts.db) : dryRun ? ":memory:" : resolve(".mq-state.sqlite");

  if (subcommand === "status") {
    const store = new SqliteStateStore({ dbPath });
    try {
      const states = await store.listAllStates();
      const snap = await store.getRuntimeSnapshot();
      const report = {
        dbPath,
        trackedPullRequests: states.length,
        states,
        metrics: snap?.metrics ?? null,
        pendingBisectionUnits: snap?.bisectionQueue.length ?? 0,
      };
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`=== Queue Status (${dbPath}) ===`);
        console.log(`Tracked PRs: ${String(states.length)} | Pending Bisection Units: ${String(report.pendingBisectionUnits)}`);
        if (states.length > 0) {
          console.table(states);
        }
        if (snap?.metrics) {
          console.table([snap.metrics]);
        }
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (subcommand !== "tick" && subcommand !== "daemon") {
    console.error(`Unknown subcommand "${subcommand}". Run \`mq --help\`.`);
    return 1;
  }

  if (!opts.repo || !opts.repo.includes("/")) {
    console.error("Error: --repo <owner/repo> is required.");
    return 1;
  }
  const [owner, repo] = opts.repo.split("/", 2) as [string, string];

  let fileConfig: Partial<QueueConfig> = {};
  if (opts.config) {
    const cfgPath = resolve(opts.config);
    if (!existsSync(cfgPath)) {
      console.error(`Error: Config file not found at ${cfgPath}`);
      return 1;
    }
    fileConfig = JSON.parse(readFileSync(cfgPath, "utf8")) as Partial<QueueConfig>;
  }

  const parseCsvFlag = (raw: string | undefined): string[] | undefined =>
    raw !== undefined
      ? raw
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      : undefined;

  const requiredChecksOverride = parseCsvFlag(opts["required-checks"]);
  const entryChecksOverride = parseCsvFlag(opts["entry-checks"]);
  const batchChecksOverride = parseCsvFlag(opts["batch-checks"]);
  const queueAppId =
    opts["queue-app-id"] !== undefined && Number.isFinite(Number(opts["queue-app-id"]))
      ? Number(opts["queue-app-id"])
      : null;

  const config = createQueueConfig({
    ...fileConfig,
    ...(opts.branch ? { targetBranch: opts.branch } : {}),
    ...(opts.mode === "standalone" || opts.mode === "hybrid" ? { mergeMode: opts.mode } : {}),
    ...(opts.approval === "standard" ||
    opts.approval === "human_only" ||
    opts.approval === "checks_only"
      ? { approvalPolicy: opts.approval }
      : {}),
    ...(requiredChecksOverride !== undefined ? { requiredCheckNames: requiredChecksOverride } : {}),
    ...(entryChecksOverride !== undefined ? { entryRequiredChecks: entryChecksOverride } : {}),
    ...(batchChecksOverride !== undefined ? { batchRequiredChecks: batchChecksOverride } : {}),
  });

  const entryChecks = resolveEntryRequiredChecks(config);
  const batchChecks = resolveBatchRequiredChecks(config);

  const strategy: StandaloneMergeStrategy =
    opts.strategy === "fast_forward_train" ? "fast_forward_train" : "squash_with_check_mirror";
  const mergeMethod: PullRequestMergeMethod =
    opts["merge-method"] === "merge" || opts["merge-method"] === "rebase"
      ? opts["merge-method"]
      : "squash";
  const envFingerprint = opts["env-fingerprint"] ?? "default-env";
  const token = resolveGitHubToken(Boolean(opts["gh-auth"]));

  const recorder: DryRunRecorder = {
    plannedActions: [],
    readRequests: 0,
    blockedMutations: 0,
  };

  const transportFetch = dryRun ? createReadOnlyFetchGuard(fetch, recorder) : fetch;

  const ghClient = new FetchGitHubClient({
    ...(opts["api-url"] ? { apiBaseUrl: opts["api-url"] } : {}),
    getInstallationToken: async () => token,
    requiredCheckNames: config.requiredCheckNames,
    ...(config.entryRequiredChecks !== undefined ? { entryRequiredChecks: entryChecks } : {}),
    ...(opts.label ? { requiredLabel: opts.label } : {}),
    fetchImpl: transportFetch,
  });

  const liveGitProvider = new GitHubHybridGitProvider({
    owner,
    repo,
    client: ghClient,
    standaloneMergeStrategy: strategy,
    pullRequestMergeMethod: mergeMethod,
    requiredCheckNames: config.requiredCheckNames,
    batchRequiredChecks: batchChecks,
  });

  const gitProvider: GitProvider = dryRun
    ? new DryRunGitProvider(liveGitProvider, recorder)
    : liveGitProvider;

  const ciProvider: CiProvider = dryRun
    ? new DryRunCiProvider(recorder)
    : new GitHubActionsCiProvider({
        owner,
        repo,
        ...(opts["api-url"] ? { apiBaseUrl: opts["api-url"] } : {}),
        getInstallationToken: async () => token,
        requiredCheckNames: batchChecks,
        fetchImpl: transportFetch,
      });

  const store = new SqliteStateStore({ dbPath });
  const notifier = new ConsoleNotifier(asJson);
  const repair = new NoopRepairDispatcher(dryRun ? recorder : undefined);

  const engine = new QueueEngine({
    config,
    envFingerprint,
    git: gitProvider,
    ci: ciProvider,
    store,
    repair,
    notifier,
  });

  const executeSingleTick = async () => {
    const preflight = await liveGitProvider.preflightBranchProtection({
      targetBranch: config.targetBranch,
      mergeMode: config.mergeMode,
      queueAppId,
    });
    const baseSha = await liveGitProvider.getTargetBaseSha(config.targetBranch);
    const openPrs = await liveGitProvider.listOpenPullRequests(config.targetBranch);

    const evaluatedPrs = openPrs.map((pr) => {
      const verdict = evaluateReadiness(pr, config);
      return {
        id: pr.id,
        number: pr.number,
        branch: pr.headBranch,
        headSha: pr.headSha.slice(0, 10),
        treeSha: pr.treeSha.slice(0, 10),
        checksPassed: pr.requiredChecksPassed,
        humanApproved: pr.humanApproved,
        botApproved: pr.botApproved,
        conflict: pr.hasMergeConflict,
        ready: verdict.ready,
        reason: verdict.reason ?? "ready",
      };
    });

    for (const pr of openPrs) {
      await engine.onEvent({ type: "manual_enqueue", prId: pr.id });
    }

    const summary = await engine.tick();
    const metrics = engine.getMetrics();

    const output = {
      repository: `${owner}/${repo}`,
      targetBranch: config.targetBranch,
      baseSha,
      dryRun,
      mergeMode: config.mergeMode,
      standaloneStrategy: strategy,
      approvalPolicy: config.approvalPolicy,
      entryRequiredChecks: entryChecks,
      batchRequiredChecks: batchChecks,
      branchProtectionPreflight: preflight,
      openPullRequestsInspected: evaluatedPrs.length,
      pullRequests: evaluatedPrs,
      tickSummary: summary,
      metrics,
      ...(dryRun
        ? {
            dryRunAudit: {
              readOnlyHttpRequests: recorder.readRequests,
              mutatingHttpRequestsBlocked: recorder.blockedMutations,
              mutatingHttpRequestsSent: 0,
              plannedActions: recorder.plannedActions,
            },
          }
        : {}),
    };

    if (asJson) {
      console.log(JSON.stringify(output, null, 2));
    } else {
      console.log(
        `\n=== [mq ${dryRun ? "DRY-RUN " : ""}TICK] ${owner}/${repo}@${config.targetBranch} (base=${baseSha.slice(0, 10)}) ===`,
      );
      console.log(
        `Mode: ${config.mergeMode} | Strategy: ${strategy} | Approval: ${config.approvalPolicy}`,
      );
      console.log(
        `Entry Checks: [${entryChecks.join(", ")}] | Batch Checks: [${batchChecks.join(", ")}]`,
      );
      if (preflight) {
        const pinnedDesc =
          preflight.checks.length > 0
            ? preflight.checks
                .map((c) => `${c.context}(app_id=${String(c.appId)})`)
                .join(", ")
            : "none";
        console.log(
          `Branch Protection: protected=${String(preflight.protected)}, enforceAdmins=${String(preflight.enforceAdmins)}, strict=${String(preflight.strict)}, checks=[${pinnedDesc}]`,
        );
        for (const warn of preflight.warnings) {
          console.warn(`[mq:preflight:WARN] ${warn}`);
        }
      }
      console.log(`Open PRs inspected: ${String(evaluatedPrs.length)}`);
      if (evaluatedPrs.length > 0) {
        console.table(evaluatedPrs);
      }
      if (dryRun) {
        console.log(
          `Dry-Run HTTP Audit: ${String(recorder.readRequests)} GET requests, 0 mutating requests sent (blocked=${String(recorder.blockedMutations)})`,
        );
        for (const action of recorder.plannedActions) {
          console.log(`  • ${action}`);
        }
      }
      console.log("Tick Summary:", JSON.stringify(summary));
    }
  };

  try {
    if (subcommand === "tick") {
      await executeSingleTick();
      return 0;
    }

    const intervalMs = Math.max(5_000, Number(opts["interval-ms"] ?? "30000"));
    if (!asJson) {
      console.log(`Starting mq daemon for ${owner}/${repo} (interval=${String(intervalMs)}ms, dryRun=${String(dryRun)})...`);
    }
    let running = true;
    const stop = () => {
      running = false;
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);

    while (running) {
      await executeSingleTick();
      if (!running) {
        break;
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    return 0;
  } finally {
    store.close();
  }
}

const isDirectExecution =
  process.argv[1] !== undefined && /[/\\]cli\.(?:js|ts)$/.test(process.argv[1]);

if (isDirectExecution) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error("[mq:fatal]", err instanceof Error ? err.message : err);
      process.exitCode = 1;
    });
}

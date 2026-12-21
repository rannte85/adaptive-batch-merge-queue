import { createHmac } from "node:crypto";
import type {
  Batch,
  PullRequest,
  RepairHandoffPayload,
  StandaloneMergeStrategy,
} from "../types.js";
import type { GitProvider, IntegrationBranchOutcome, RepairDispatcher } from "./interfaces.js";

/**
 * Authoritative GitHub GraphQL mutation for handing pre-verified PRs to
 * GitHub Enterprise Native Merge Queue (`merge_group`).
 */
export const ENQUEUE_PULL_REQUEST_MUTATION = `
mutation EnqueuePR($input: EnqueuePullRequestInput!) {
  enqueuePullRequest(input: $input) {
    mergeQueueEntry {
      id
      state
      position
    }
  }
}
`.trim();

export type PullRequestMergeMethod = "squash" | "merge" | "rebase";

export interface CheckMirrorPayload {
  checkNames: readonly string[];
  batchId: string;
  integrationBranch: string;
  combinedTreeSha: string;
}

export interface PinnedRequiredCheck {
  context: string;
  appId: number | null;
  source: "branch_protection" | "ruleset";
}

export interface BranchProtectionSnapshot {
  protected: boolean;
  enforceAdmins: boolean;
  strict: boolean;
  checks: PinnedRequiredCheck[];
}

export interface BranchProtectionPreflight extends BranchProtectionSnapshot {
  conflictingPinnedChecks: PinnedRequiredCheck[];
  hasSquashMirrorConflict: boolean;
  recommendedStrategy: StandaloneMergeStrategy;
  warnings: string[];
}

export const GITHUB_ACTIONS_APP_ID = 15368;

export function evaluateBranchProtectionPreflight(
  snapshot: BranchProtectionSnapshot,
  options: {
    mergeMode: "standalone" | "hybrid";
    standaloneMergeStrategy: StandaloneMergeStrategy;
    queueAppId?: number | null | undefined;
  },
): BranchProtectionPreflight {
  const queueAppId = options.queueAppId ?? null;
  const conflictingPinnedChecks = snapshot.checks.filter(
    (chk) => chk.appId !== null && (queueAppId === null || chk.appId !== queueAppId),
  );

  const hasSquashMirrorConflict =
    options.mergeMode === "standalone" &&
    options.standaloneMergeStrategy === "squash_with_check_mirror" &&
    conflictingPinnedChecks.length > 0;

  const warnings: string[] = [];
  if (hasSquashMirrorConflict) {
    const formatted = conflictingPinnedChecks
      .map((c) =>
        c.appId === GITHUB_ACTIONS_APP_ID
          ? `${c.context} (app_id=${String(c.appId)} [GitHub Actions])`
          : `${c.context} (app_id=${String(c.appId)})`,
      )
      .join(", ");
    warnings.push(
      `Target branch pins required status checks to specific GitHub App IDs: [${formatted}]` +
        (snapshot.enforceAdmins ? " with enforce_admins=true." : ".") +
        ` GitHub will reject mirrored Check Runs from a different App ID and all POST /statuses fallbacks during PUT /pulls/{n}/merge (HTTP 405). ` +
        `Remediation: (1) switch standaloneMergeStrategy to "fast_forward_train" so the batch commit verified directly by app_id=${String(conflictingPinnedChecks[0]?.appId)} is fast-forwarded onto the target branch, OR ` +
        `(2) set the expected check source in GitHub Branch Protection / Rulesets to "Any source" (app_id=null) or your Queue Engine App ID.`,
    );
  }

  return {
    ...snapshot,
    conflictingPinnedChecks,
    hasSquashMirrorConflict,
    recommendedStrategy: hasSquashMirrorConflict
      ? "fast_forward_train"
      : options.standaloneMergeStrategy,
    warnings,
  };
}

export interface GitHubClient {
  getPullRequest(owner: string, repo: string, number: number): Promise<PullRequest>;
  listOpenPullRequests?(owner: string, repo: string, targetBranch: string): Promise<PullRequest[]>;
  inspectBranchProtection?(
    owner: string,
    repo: string,
    branch: string,
  ): Promise<BranchProtectionSnapshot>;
  getBranchSha(owner: string, repo: string, branch: string): Promise<string>;
  enqueuePullRequestInMergeQueue(pullRequestNodeId: string): Promise<void>;
  deleteRef(owner: string, repo: string, ref: string): Promise<void>;
  createIntegrationBranch?:
    | ((
        owner: string,
        repo: string,
        baseSha: string,
        prNumbers: number[],
      ) => Promise<IntegrationBranchOutcome>)
    | undefined;
  mergeBranch?:
    | ((owner: string, repo: string, targetBranch: string, headBranch: string) => Promise<void>)
    | undefined;
  fastForwardBranch?(
    owner: string,
    repo: string,
    targetBranch: string,
    targetSha: string,
  ): Promise<void>;
  mirrorChecksToCommit?(
    owner: string,
    repo: string,
    headSha: string,
    payload: CheckMirrorPayload,
  ): Promise<void>;
  mergePullRequest?(
    owner: string,
    repo: string,
    number: number,
    expectedHeadSha: string,
    method: PullRequestMergeMethod,
  ): Promise<{ merged: boolean; sha?: string | undefined; status: number; message?: string | undefined }>;
  updatePullRequestBranch?(
    owner: string,
    repo: string,
    number: number,
    expectedHeadSha: string,
  ): Promise<{ newHeadSha: string }>;
}

export interface GitHubPrIdentity {
  number: number;
  nodeId: string;
}

export interface GitHubHybridAdapterOptions {
  owner: string;
  repo: string;
  client: GitHubClient;
  resolvePrIdentity?: ((prId: string) => GitHubPrIdentity) | undefined;
  standaloneMergeStrategy?: StandaloneMergeStrategy | undefined;
  pullRequestMergeMethod?: PullRequestMergeMethod | undefined;
  mirrorRequiredChecksToPrHead?: boolean | undefined;
  requiredCheckNames?: readonly string[] | undefined;
  batchRequiredChecks?: readonly string[] | undefined;
  autoUpdateBranchOnStrict405?: boolean | undefined;
}

export class GitHubHybridGitProvider implements GitProvider {
  private readonly owner: string;
  private readonly repo: string;
  private readonly client: GitHubClient;
  private readonly customIdentityResolver: ((prId: string) => GitHubPrIdentity) | undefined;
  private readonly standaloneMergeStrategy: StandaloneMergeStrategy;
  private readonly pullRequestMergeMethod: PullRequestMergeMethod;
  private readonly mirrorRequiredChecksToPrHead: boolean;
  private readonly requiredCheckNames: readonly string[];
  private readonly autoUpdateBranchOnStrict405: boolean;

  constructor(options: GitHubHybridAdapterOptions) {
    this.owner = options.owner;
    this.repo = options.repo;
    this.client = options.client;
    this.customIdentityResolver = options.resolvePrIdentity;
    this.standaloneMergeStrategy = options.standaloneMergeStrategy ?? "squash_with_check_mirror";
    this.pullRequestMergeMethod = options.pullRequestMergeMethod ?? "squash";
    this.mirrorRequiredChecksToPrHead = options.mirrorRequiredChecksToPrHead ?? true;
    this.requiredCheckNames = options.batchRequiredChecks ?? options.requiredCheckNames ?? [];
    this.autoUpdateBranchOnStrict405 = options.autoUpdateBranchOnStrict405 ?? true;
  }

  public async preflightBranchProtection(options: {
    targetBranch: string;
    mergeMode: "standalone" | "hybrid";
    queueAppId?: number | null | undefined;
  }): Promise<BranchProtectionPreflight | null> {
    if (!this.client.inspectBranchProtection) {
      return null;
    }
    const snapshot = await this.client.inspectBranchProtection(
      this.owner,
      this.repo,
      options.targetBranch,
    );
    return evaluateBranchProtectionPreflight(snapshot, {
      mergeMode: options.mergeMode,
      standaloneMergeStrategy: this.standaloneMergeStrategy,
      queueAppId: options.queueAppId,
    });
  }

  private resolveIdentity(prId: string): GitHubPrIdentity {
    if (this.customIdentityResolver) {
      return this.customIdentityResolver(prId);
    }
    if (this.client instanceof FetchGitHubClient) {
      const known = this.client.getKnownIdentity(prId);
      if (known) {
        return known;
      }
    }
    const numeric = Number(prId.replace(/^pr-/, ""));
    if (!Number.isInteger(numeric) || numeric <= 0) {
      throw new Error(`Cannot infer pull request number from prId "${prId}"`);
    }
    return { number: numeric, nodeId: "" };
  }

  public async listOpenPullRequests(targetBranch: string): Promise<PullRequest[]> {
    if (!this.client.listOpenPullRequests) {
      throw new Error("GitHubClient.listOpenPullRequests is not implemented");
    }
    return this.client.listOpenPullRequests(this.owner, this.repo, targetBranch);
  }

  public async getPullRequest(id: string): Promise<PullRequest> {
    const { number } = this.resolveIdentity(id);
    return this.client.getPullRequest(this.owner, this.repo, number);
  }

  public async getTargetBaseSha(targetBranch: string): Promise<string> {
    return this.client.getBranchSha(this.owner, this.repo, targetBranch);
  }

  public async createIntegrationBranch(
    baseSha: string,
    prIds: string[],
  ): Promise<IntegrationBranchOutcome> {
    if (!this.client.createIntegrationBranch) {
      throw new Error("GitHubClient.createIntegrationBranch is required to build ephemeral batch branches");
    }
    const numbers = prIds.map((id) => this.resolveIdentity(id).number);
    return this.client.createIntegrationBranch(this.owner, this.repo, baseSha, numbers);
  }

  /**
   * Commits a verified standalone batch onto `targetBranch`, solving the branch-protection
   * SHA mismatch (`enforce_admins: true` + required checks on `main`) via one of two strategies:
   *
   * 1. `squash_with_check_mirror` (default):
   *    Mirrors the verified batch check results onto each constituent PR's `head.sha` via the
   *    GitHub App Check Runs API (with Commit Status fallback), then merges each PR via the
   *    Pull Request Merge API (`squash` / `merge` / `rebase`). If `strict: true` ("Require branches
   *    to be up to date") triggers HTTP 405 on subsequent PRs in the same batch, updates the PR
   *    branch, re-mirrors the batch verification onto the updated `head.sha`, and completes merge.
   *
   * 2. `fast_forward_train`:
   *    Atomically fast-forwards `refs/heads/{targetBranch}` (`force: false`) to the tip commit
   *    of `batch.integrationBranch`, which already carries the authentic green CI check runs
   *    and closes all constituent PRs as Merged in a single ref update.
   */
  public async mergeBatch(targetBranch: string, batch: Batch): Promise<void> {
    // Backwards compatibility if a custom `client.mergeBranch` hook was explicitly supplied
    if (
      this.client.mergeBranch &&
      !(this.client instanceof FetchGitHubClient)
    ) {
      await this.client.mergeBranch(this.owner, this.repo, targetBranch, batch.integrationBranch);
      return;
    }

    if (this.standaloneMergeStrategy === "fast_forward_train") {
      if (!this.client.fastForwardBranch) {
        throw new Error("GitHubClient.fastForwardBranch is required for fast_forward_train strategy");
      }
      const batchHeadSha = await this.client.getBranchSha(
        this.owner,
        this.repo,
        batch.integrationBranch,
      );
      await this.client.fastForwardBranch(this.owner, this.repo, targetBranch, batchHeadSha);
      return;
    }

    // Default: `squash_with_check_mirror`
    if (!this.client.mergePullRequest) {
      if (this.client.mergeBranch) {
        await this.client.mergeBranch(this.owner, this.repo, targetBranch, batch.integrationBranch);
        return;
      }
      throw new Error("GitHubClient.mergePullRequest is required for squash_with_check_mirror strategy");
    }

    const mirrorPayload: CheckMirrorPayload = {
      checkNames: this.requiredCheckNames,
      batchId: batch.id,
      integrationBranch: batch.integrationBranch,
      combinedTreeSha: batch.combinedTreeSha,
    };

    for (const prId of batch.prIds) {
      const { number } = this.resolveIdentity(prId);
      const pr = await this.client.getPullRequest(this.owner, this.repo, number);
      let activeHeadSha = pr.headSha;

      if (
        this.mirrorRequiredChecksToPrHead &&
        this.requiredCheckNames.length > 0 &&
        this.client.mirrorChecksToCommit
      ) {
        await this.client.mirrorChecksToCommit(this.owner, this.repo, activeHeadSha, mirrorPayload);
      }

      const firstAttempt = await this.client.mergePullRequest(
        this.owner,
        this.repo,
        number,
        activeHeadSha,
        this.pullRequestMergeMethod,
      );

      if (firstAttempt.merged) {
        continue;
      }

      if (
        firstAttempt.status === 405 &&
        this.autoUpdateBranchOnStrict405 &&
        this.client.updatePullRequestBranch
      ) {
        const updated = await this.client.updatePullRequestBranch(
          this.owner,
          this.repo,
          number,
          activeHeadSha,
        );
        activeHeadSha = updated.newHeadSha;

        if (
          this.mirrorRequiredChecksToPrHead &&
          this.requiredCheckNames.length > 0 &&
          this.client.mirrorChecksToCommit
        ) {
          await this.client.mirrorChecksToCommit(this.owner, this.repo, activeHeadSha, mirrorPayload);
        }

        const retryAttempt = await this.client.mergePullRequest(
          this.owner,
          this.repo,
          number,
          activeHeadSha,
          this.pullRequestMergeMethod,
        );
        if (retryAttempt.merged) {
          continue;
        }
        throw new Error(
          `Pull request #${String(number)} merge failed after branch update (HTTP ${String(retryAttempt.status)}: ${retryAttempt.message ?? "unknown"})`,
        );
      }

      throw new Error(
        `Pull request #${String(number)} merge failed (HTTP ${String(firstAttempt.status)}: ${firstAttempt.message ?? "unknown"})`,
      );
    }
  }

  public async enqueueNativeMergeQueue(prIds: string[]): Promise<void> {
    for (const prId of prIds) {
      let { nodeId, number } = this.resolveIdentity(prId);
      if (!nodeId && this.client instanceof FetchGitHubClient) {
        await this.client.getPullRequest(this.owner, this.repo, number);
        nodeId = this.client.getKnownIdentity(prId)?.nodeId ?? "";
      }
      if (!nodeId) {
        throw new Error(`Missing GraphQL nodeId for ${prId}; cannot call enqueuePullRequest`);
      }
      await this.client.enqueuePullRequestInMergeQueue(nodeId);
    }
  }

  public async deleteBranch(branch: string): Promise<void> {
    await this.client.deleteRef(this.owner, this.repo, `heads/${branch}`);
  }
}

export interface FetchGitHubClientOptions {
  apiBaseUrl?: string | undefined;
  graphqlUrl?: string | undefined;
  getInstallationToken: () => Promise<string>;
  requiredCheckNames?: readonly string[] | undefined;
  entryRequiredChecks?: readonly string[] | undefined;
  requiredLabel?: string | undefined;
  fallbackToCommitStatusOnCheckMirror403?: boolean | undefined;
  branchPrefix?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}

interface GitHubCheckRunDto {
  name: string;
  status: string;
  conclusion: string | null;
}

interface GitHubStatusDto {
  context: string;
  state: string;
}

interface GitHubReviewDto {
  state: string;
  user: { id: number; type: string } | null;
}

interface GitHubPullDto {
  number: number;
  node_id: string;
  draft?: boolean;
  mergeable: boolean | null;
  mergeable_state?: string;
  updated_at: string;
  labels?: Array<{ name: string }>;
  head: { ref: string; sha: string };
  base: { sha: string; ref?: string };
}

function parsePriorityFromLabels(labels: readonly { name: string }[] | undefined): number {
  if (!labels) {
    return 0;
  }
  let best = 0;
  for (const lbl of labels) {
    const lower = lbl.name.trim().toLowerCase();
    if (lower === "mq:priority-urgent") {
      best = Math.max(best, 200);
    } else if (lower === "mq:priority-high") {
      best = Math.max(best, 100);
    } else if (lower.startsWith("mq:priority-")) {
      const n = Number(lower.slice("mq:priority-".length));
      if (Number.isFinite(n)) {
        best = Math.max(best, n);
      }
    }
  }
  return best;
}

function evaluateCheckReadiness(
  isDraft: boolean,
  requiredCheckNames: readonly string[],
  checkRuns: readonly GitHubCheckRunDto[],
  statuses: readonly GitHubStatusDto[],
  allowZeroChecksWhenEmpty = false,
): boolean {
  if (isDraft) {
    return false;
  }
  if (requiredCheckNames.length === 0 && allowZeroChecksWhenEmpty) {
    return true;
  }
  const byName = new Map<string, string>();
  for (const st of statuses) {
    const key = st.context.trim().toLowerCase();
    if (key) {
      byName.set(key, st.state === "success" ? "success" : st.state);
    }
  }
  for (const cr of checkRuns) {
    const key = cr.name.trim().toLowerCase();
    if (!key) {
      continue;
    }
    if (cr.status !== "completed") {
      byName.set(key, "pending");
    } else {
      byName.set(key, cr.conclusion ?? "failure");
    }
  }

  if (requiredCheckNames.length > 0) {
    return requiredCheckNames.every((req) => {
      const res = byName.get(req.trim().toLowerCase());
      return res === "success" || res === "neutral" || res === "skipped";
    });
  }

  if (byName.size === 0) {
    return false;
  }
  for (const val of byName.values()) {
    if (val !== "success" && val !== "neutral" && val !== "skipped") {
      return false;
    }
  }
  return true;
}

function evaluateReviewApprovals(reviews: readonly GitHubReviewDto[]): {
  humanApproved: boolean;
  botApproved: boolean;
} {
  const latestByUser = new Map<number, { isHuman: boolean; state: string }>();
  for (const rev of reviews) {
    if (!rev.user) {
      continue;
    }
    const upper = rev.state.toUpperCase();
    if (upper !== "APPROVED" && upper !== "CHANGES_REQUESTED" && upper !== "DISMISSED") {
      continue;
    }
    latestByUser.set(rev.user.id, {
      isHuman: rev.user.type === "User",
      state: upper,
    });
  }

  let humanApprovedCount = 0;
  let humanChangesRequested = false;
  let botApprovedCount = 0;

  for (const entry of latestByUser.values()) {
    if (entry.isHuman) {
      if (entry.state === "APPROVED") {
        humanApprovedCount += 1;
      } else if (entry.state === "CHANGES_REQUESTED") {
        humanChangesRequested = true;
      }
    } else if (entry.state === "APPROVED") {
      botApprovedCount += 1;
    }
  }

  return {
    humanApproved: humanApprovedCount > 0 && !humanChangesRequested,
    botApproved: botApprovedCount > 0,
  };
}

/**
 * Full production REST + GraphQL GitHub client backed exclusively by standard `fetch`.
 */
export class FetchGitHubClient implements GitHubClient {
  private readonly apiBaseUrl: string;
  private readonly graphqlUrl: string;
  private readonly getInstallationToken: () => Promise<string>;
  private readonly entryCheckNames: readonly string[];
  private readonly explicitEmptyEntryChecks: boolean;
  private readonly requiredLabel: string | undefined;
  private readonly fallbackToCommitStatus: boolean;
  private readonly branchPrefix: string;
  private readonly fetchImpl: typeof fetch;
  private readonly identities = new Map<string, GitHubPrIdentity>();

  public createIntegrationBranch?: GitHubClient["createIntegrationBranch"];
  public mergeBranch?: GitHubClient["mergeBranch"];

  constructor(options: FetchGitHubClientOptions) {
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.graphqlUrl = options.graphqlUrl ?? `${this.apiBaseUrl}/graphql`;
    this.getInstallationToken = options.getInstallationToken;
    if (options.entryRequiredChecks !== undefined) {
      this.entryCheckNames = options.entryRequiredChecks;
      this.explicitEmptyEntryChecks = options.entryRequiredChecks.length === 0;
    } else {
      this.entryCheckNames = options.requiredCheckNames ?? [];
      this.explicitEmptyEntryChecks = false;
    }
    this.requiredLabel = options.requiredLabel;
    this.fallbackToCommitStatus = options.fallbackToCommitStatusOnCheckMirror403 ?? true;
    this.branchPrefix = (options.branchPrefix ?? "mq/tmp-batch").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;

    this.createIntegrationBranch = this.defaultCreateIntegrationBranch.bind(this);
    this.mergeBranch = this.defaultMergeBranchCommit.bind(this);
  }

  public getKnownIdentity(prId: string): GitHubPrIdentity | undefined {
    return this.identities.get(prId);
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

  public async listOpenPullRequests(
    owner: string,
    repo: string,
    targetBranch: string,
  ): Promise<PullRequest[]> {
    const hdrs = await this.headers();
    const url = `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&base=${encodeURIComponent(targetBranch)}&sort=created&direction=asc&per_page=100`;
    const res = await this.fetchImpl(url, { headers: hdrs });
    if (!res.ok) {
      throw new Error(`GitHub listOpenPullRequests failed with HTTP ${String(res.status)}`);
    }
    const items = (await res.json()) as GitHubPullDto[];
    const filtered = this.requiredLabel
      ? items.filter((p) =>
          (p.labels ?? []).some(
            (l) => l.name.trim().toLowerCase() === this.requiredLabel!.trim().toLowerCase(),
          ),
        )
      : items;

    const results: PullRequest[] = [];
    for (const item of filtered) {
      results.push(await this.hydratePullDto(owner, repo, item, hdrs));
    }
    return results;
  }

  public async getPullRequest(owner: string, repo: string, number: number): Promise<PullRequest> {
    const hdrs = await this.headers();
    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${String(number)}`,
      { headers: hdrs },
    );
    if (!res.ok) {
      throw new Error(`GitHub getPullRequest(#${String(number)}) failed with HTTP ${String(res.status)}`);
    }
    const data = (await res.json()) as GitHubPullDto;
    return this.hydratePullDto(owner, repo, data, hdrs);
  }

  private async hydratePullDto(
    owner: string,
    repo: string,
    data: GitHubPullDto,
    hdrs: Record<string, string>,
  ): Promise<PullRequest> {
    const encOwner = encodeURIComponent(owner);
    const encRepo = encodeURIComponent(repo);
    const encSha = encodeURIComponent(data.head.sha);

    const [commitRes, checksRes, statusRes, reviewsRes] = await Promise.all([
      this.fetchImpl(`${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/git/commits/${encSha}`, {
        headers: hdrs,
      }),
      this.fetchImpl(
        `${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/commits/${encSha}/check-runs?per_page=100`,
        { headers: hdrs },
      ),
      this.fetchImpl(`${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/commits/${encSha}/status`, {
        headers: hdrs,
      }),
      this.fetchImpl(
        `${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/pulls/${String(data.number)}/reviews?per_page=100`,
        { headers: hdrs },
      ),
    ]);

    if (!commitRes.ok) {
      throw new Error(`GitHub getCommit(${data.head.sha}) failed with HTTP ${String(commitRes.status)}`);
    }
    const commitData = (await commitRes.json()) as { tree: { sha: string } };

    const checkRuns: GitHubCheckRunDto[] = checksRes.ok
      ? (((await checksRes.json()) as { check_runs?: GitHubCheckRunDto[] }).check_runs ?? [])
      : [];
    const statuses: GitHubStatusDto[] = statusRes.ok
      ? (((await statusRes.json()) as { statuses?: GitHubStatusDto[] }).statuses ?? [])
      : [];
    const reviews: GitHubReviewDto[] = reviewsRes.ok
      ? ((await reviewsRes.json()) as GitHubReviewDto[])
      : [];

    const prId = `pr-${String(data.number)}`;
    if (data.node_id) {
      this.identities.set(prId, { number: data.number, nodeId: data.node_id });
    }

    const requiredChecksPassed = evaluateCheckReadiness(
      Boolean(data.draft),
      this.entryCheckNames,
      checkRuns,
      statuses,
      this.explicitEmptyEntryChecks,
    );
    const { humanApproved, botApproved } = evaluateReviewApprovals(reviews);

    return {
      id: prId,
      number: data.number,
      headBranch: data.head.ref,
      headSha: data.head.sha,
      treeSha: commitData.tree.sha,
      baseSha: data.base.sha,
      priority: parsePriorityFromLabels(data.labels),
      hasMergeConflict: data.mergeable === false || data.mergeable_state === "dirty",
      requiredChecksPassed,
      humanApproved,
      botApproved,
      updatedAt: data.updated_at,
    };
  }

  public async getBranchSha(owner: string, repo: string, branch: string): Promise<string> {
    const encodedBranch = branch
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodedBranch}`,
      { headers: await this.headers() },
    );
    if (!res.ok) {
      throw new Error(`GitHub getBranchSha(${branch}) failed with HTTP ${String(res.status)}`);
    }
    const data = (await res.json()) as { object: { sha: string } };
    return data.object.sha;
  }

  public async inspectBranchProtection(
    owner: string,
    repo: string,
    branch: string,
  ): Promise<BranchProtectionSnapshot> {
    const hdrs = await this.headers();
    const encOwner = encodeURIComponent(owner);
    const encRepo = encodeURIComponent(repo);
    const encodedBranch = branch
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");

    let isProtected = false;
    let enforceAdmins = false;
    let strict = false;
    const checks: PinnedRequiredCheck[] = [];
    const seen = new Set<string>();

    const protRes = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/branches/${encodedBranch}/protection`,
      { headers: hdrs },
    );

    if (protRes.ok) {
      isProtected = true;
      const prot = (await protRes.json()) as {
        enforce_admins?: { enabled?: boolean };
        required_status_checks?: {
          strict?: boolean;
          contexts?: string[];
          checks?: Array<{ context: string; app_id?: number | null }>;
        } | null;
      };
      enforceAdmins = Boolean(prot.enforce_admins?.enabled);
      strict = Boolean(prot.required_status_checks?.strict);

      for (const item of prot.required_status_checks?.checks ?? []) {
        const appId = item.app_id ?? null;
        const key = `${item.context.trim().toLowerCase()}::${String(appId)}`;
        if (!seen.has(key)) {
          seen.add(key);
          checks.push({
            context: item.context,
            appId,
            source: "branch_protection",
          });
        }
      }
      if ((prot.required_status_checks?.checks ?? []).length === 0) {
        for (const ctx of prot.required_status_checks?.contexts ?? []) {
          const key = `${ctx.trim().toLowerCase()}::null`;
          if (!seen.has(key)) {
            seen.add(key);
            checks.push({
              context: ctx,
              appId: null,
              source: "branch_protection",
            });
          }
        }
      }
    }

    const rulesRes = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/rules/branches/${encodedBranch}`,
      { headers: hdrs },
    );
    if (rulesRes.ok) {
      const rules = (await rulesRes.json()) as Array<{
        type?: string;
        parameters?: {
          strict_required_status_checks_policy?: boolean;
          required_status_checks?: Array<{ context: string; integration_id?: number | null }>;
        };
      }>;
      for (const rule of rules) {
        if (rule.type !== "required_status_checks") {
          continue;
        }
        isProtected = true;
        if (rule.parameters?.strict_required_status_checks_policy) {
          strict = true;
        }
        for (const item of rule.parameters?.required_status_checks ?? []) {
          const appId = item.integration_id ?? null;
          const key = `${item.context.trim().toLowerCase()}::${String(appId)}`;
          if (!seen.has(key)) {
            seen.add(key);
            checks.push({
              context: item.context,
              appId,
              source: "ruleset",
            });
          }
        }
      }
    }

    return {
      protected: isProtected,
      enforceAdmins,
      strict,
      checks,
    };
  }

  private async defaultCreateIntegrationBranch(
    owner: string,
    repo: string,
    baseSha: string,
    prNumbers: number[],
  ): Promise<IntegrationBranchOutcome> {
    const hdrs = await this.headers();
    const encOwner = encodeURIComponent(owner);
    const encRepo = encodeURIComponent(repo);
    const nonce = `${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
    const branchName = `${this.branchPrefix}-${nonce}`;

    // 1. Create ephemeral ref at baseSha
    const createRes = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/git/refs`,
      {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({
          ref: `refs/heads/${branchName}`,
          sha: baseSha,
        }),
      },
    );
    if (!createRes.ok) {
      throw new Error(`GitHub createIntegrationBranch ref creation failed with HTTP ${String(createRes.status)}`);
    }

    let currentHeadSha = baseSha;
    let combinedTreeSha = "";

    // 2. Merge each PR head sequentially to pinpoint exact conflicting PR if any
    for (const prNum of prNumbers) {
      const prRes = await this.fetchImpl(
        `${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/pulls/${String(prNum)}`,
        { headers: hdrs },
      );
      if (!prRes.ok) {
        await this.deleteRef(owner, repo, `heads/${branchName}`);
        throw new Error(`Failed to fetch PR #${String(prNum)} during integration branch assembly`);
      }
      const prDto = (await prRes.json()) as GitHubPullDto;

      const mergeRes = await this.fetchImpl(
        `${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/merges`,
        {
          method: "POST",
          headers: hdrs,
          body: JSON.stringify({
            base: branchName,
            head: prDto.head.sha,
            commit_message: `chore(mq): integrate PR #${String(prNum)}`,
          }),
        },
      );

      if (mergeRes.status === 409) {
        await this.deleteRef(owner, repo, `heads/${branchName}`);
        return {
          ok: false,
          conflictPrId: `pr-${String(prNum)}`,
          reason: "merge_conflict",
        };
      }

      if (mergeRes.status === 201) {
        const mergedCommit = (await mergeRes.json()) as {
          sha: string;
          commit: { tree: { sha: string } };
        };
        currentHeadSha = mergedCommit.sha;
        combinedTreeSha = mergedCommit.commit.tree.sha;
      } else if (mergeRes.status === 204) {
        // Already up-to-date with currentHeadSha
      } else {
        await this.deleteRef(owner, repo, `heads/${branchName}`);
        throw new Error(
          `GitHub integration merge for PR #${String(prNum)} failed with HTTP ${String(mergeRes.status)}`,
        );
      }
    }

    if (!combinedTreeSha) {
      const commitRes = await this.fetchImpl(
        `${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/git/commits/${encodeURIComponent(currentHeadSha)}`,
        { headers: hdrs },
      );
      if (!commitRes.ok) {
        await this.deleteRef(owner, repo, `heads/${branchName}`);
        throw new Error(`Failed to resolve combined tree SHA (HTTP ${String(commitRes.status)})`);
      }
      const commitData = (await commitRes.json()) as { tree: { sha: string } };
      combinedTreeSha = commitData.tree.sha;
    }

    return {
      ok: true,
      branch: branchName,
      combinedTreeSha,
      headSha: currentHeadSha,
    };
  }

  private async defaultMergeBranchCommit(
    owner: string,
    repo: string,
    targetBranch: string,
    headBranch: string,
  ): Promise<void> {
    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/merges`,
      {
        method: "POST",
        headers: await this.headers(),
        body: JSON.stringify({
          base: targetBranch,
          head: headBranch,
          commit_message: `chore(mq): merge verified batch ${headBranch}`,
        }),
      },
    );
    if (!res.ok && res.status !== 204) {
      throw new Error(`GitHub mergeBranch failed with HTTP ${String(res.status)}`);
    }
  }

  public async fastForwardBranch(
    owner: string,
    repo: string,
    targetBranch: string,
    targetSha: string,
  ): Promise<void> {
    const encodedBranch = targetBranch
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs/heads/${encodedBranch}`,
      {
        method: "PATCH",
        headers: await this.headers(),
        body: JSON.stringify({
          sha: targetSha,
          force: false,
        }),
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `GitHub fastForwardBranch(${targetBranch} -> ${targetSha}) failed with HTTP ${String(res.status)}: ${text}`,
      );
    }
  }

  public async mirrorChecksToCommit(
    owner: string,
    repo: string,
    headSha: string,
    payload: CheckMirrorPayload,
  ): Promise<void> {
    const hdrs = await this.headers();
    const encOwner = encodeURIComponent(owner);
    const encRepo = encodeURIComponent(repo);
    const completedAt = new Date().toISOString();

    for (const checkName of payload.checkNames) {
      const checkRes = await this.fetchImpl(
        `${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/check-runs`,
        {
          method: "POST",
          headers: hdrs,
          body: JSON.stringify({
            name: checkName,
            head_sha: headSha,
            status: "completed",
            conclusion: "success",
            completed_at: completedAt,
            output: {
              title: `Verified in speculative batch ${payload.batchId}`,
              summary: `Batch branch \`${payload.integrationBranch}\` (combined tree \`${payload.combinedTreeSha}\`) passed required verification.`,
            },
          }),
        },
      );

      if (checkRes.ok) {
        continue;
      }

      if (checkRes.status === 403 && this.fallbackToCommitStatus) {
        const statusRes = await this.fetchImpl(
          `${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/statuses/${encodeURIComponent(headSha)}`,
          {
            method: "POST",
            headers: hdrs,
            body: JSON.stringify({
              state: "success",
              context: checkName,
              description: `Verified in merge-queue batch ${payload.batchId}`,
            }),
          },
        );
        if (statusRes.ok) {
          continue;
        }
      }

      throw new Error(
        `Failed to mirror required check "${checkName}" onto ${headSha} (HTTP ${String(checkRes.status)})`,
      );
    }
  }

  public async mergePullRequest(
    owner: string,
    repo: string,
    number: number,
    expectedHeadSha: string,
    method: PullRequestMergeMethod,
  ): Promise<{ merged: boolean; sha?: string | undefined; status: number; message?: string | undefined }> {
    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${String(number)}/merge`,
      {
        method: "PUT",
        headers: await this.headers(),
        body: JSON.stringify({
          sha: expectedHeadSha,
          merge_method: method,
        }),
      },
    );

    const body = (await res.json().catch(() => ({}))) as {
      merged?: boolean;
      sha?: string;
      message?: string;
    };

    if (res.ok && body.merged) {
      return { merged: true, sha: body.sha, status: res.status };
    }
    return {
      merged: false,
      status: res.status,
      message: body.message,
    };
  }

  public async updatePullRequestBranch(
    owner: string,
    repo: string,
    number: number,
    expectedHeadSha: string,
  ): Promise<{ newHeadSha: string }> {
    const hdrs = await this.headers();
    const encOwner = encodeURIComponent(owner);
    const encRepo = encodeURIComponent(repo);

    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/pulls/${String(number)}/update-branch`,
      {
        method: "PUT",
        headers: hdrs,
        body: JSON.stringify({ expected_head_sha: expectedHeadSha }),
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `GitHub updatePullRequestBranch(#${String(number)}) failed with HTTP ${String(res.status)}: ${text}`,
      );
    }

    const prRes = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encOwner}/${encRepo}/pulls/${String(number)}`,
      { headers: hdrs },
    );
    if (!prRes.ok) {
      throw new Error(`GitHub getPullRequest after update-branch failed with HTTP ${String(prRes.status)}`);
    }
    const prData = (await prRes.json()) as GitHubPullDto;
    return { newHeadSha: prData.head.sha };
  }

  public async enqueuePullRequestInMergeQueue(pullRequestNodeId: string): Promise<void> {
    const res = await this.fetchImpl(this.graphqlUrl, {
      method: "POST",
      headers: await this.headers(),
      body: JSON.stringify({
        query: ENQUEUE_PULL_REQUEST_MUTATION,
        variables: {
          input: { pullRequestId: pullRequestNodeId },
        },
      }),
    });
    if (!res.ok) {
      throw new Error(`GitHub GraphQL enqueuePullRequest failed with HTTP ${String(res.status)}`);
    }
    const payload = (await res.json()) as { errors?: Array<{ message: string }> };
    if (payload.errors && payload.errors.length > 0) {
      const msg = payload.errors.map((e) => e.message).join("; ");
      throw new Error(`GitHub GraphQL enqueuePullRequest returned errors: ${msg}`);
    }
  }

  public async deleteRef(owner: string, repo: string, ref: string): Promise<void> {
    const encodedRef = ref
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs/${encodedRef}`,
      {
        method: "DELETE",
        headers: await this.headers(),
      },
    );
    if (!res.ok && res.status !== 404 && res.status !== 422) {
      throw new Error(`GitHub deleteRef(${ref}) failed with HTTP ${String(res.status)}`);
    }
  }
}

export function buildRepairHandoffPayload(params: {
  pr: PullRequest;
  failedCheckNames: string[];
  attempt: number;
  maxRetries: number;
  bisectionParentBatchId?: string | undefined;
}): RepairHandoffPayload {
  const scopeNote = params.bisectionParentBatchId
    ? `Isolated from batch ${params.bisectionParentBatchId}`
    : "Isolated in single-PR verification";
  return {
    schemaVersion: "1.0",
    prId: params.pr.id,
    prNumber: params.pr.number,
    headBranch: params.pr.headBranch,
    baseSha: params.pr.baseSha,
    failedCheckNames: [...params.failedCheckNames],
    ...(params.bisectionParentBatchId !== undefined
      ? { bisectionParentBatchId: params.bisectionParentBatchId }
      : {}),
    attempt: params.attempt,
    maxRetries: params.maxRetries,
    instructionSummary: `${scopeNote}; fix failing checks (${params.failedCheckNames.join(", ") || "unknown"}) on ${params.pr.headBranch} only without merging or mutating target branch`,
  };
}

export function signRepairWebhookBody(rawBody: string, secret: string): string {
  const digest = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return `sha256=${digest}`;
}

export interface WebhookRepairDispatcherOptions {
  webhookUrl: string;
  hmacSecret: string;
  resolvePayloadContext: (
    prId: string,
    failedChecks: string[],
  ) => Promise<RepairHandoffPayload>;
  fetchImpl?: typeof fetch;
}

export class WebhookRepairDispatcher implements RepairDispatcher {
  private readonly webhookUrl: string;
  private readonly hmacSecret: string;
  private readonly resolvePayloadContext: WebhookRepairDispatcherOptions["resolvePayloadContext"];
  private readonly fetchImpl: typeof fetch;

  constructor(options: WebhookRepairDispatcherOptions) {
    this.webhookUrl = options.webhookUrl;
    this.hmacSecret = options.hmacSecret;
    this.resolvePayloadContext = options.resolvePayloadContext;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public async dispatchRepair(
    prId: string,
    _reason: string,
    failedChecks: string[],
  ): Promise<void> {
    const payload = await this.resolvePayloadContext(prId, failedChecks);
    const body = JSON.stringify(payload);
    const signature = signRepairWebhookBody(body, this.hmacSecret);
    const res = await this.fetchImpl(this.webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-MQ-Signature-256": signature,
      },
      body,
    });
    if (!res.ok) {
      throw new Error(`Repair webhook dispatch failed with HTTP ${String(res.status)}`);
    }
  }
}

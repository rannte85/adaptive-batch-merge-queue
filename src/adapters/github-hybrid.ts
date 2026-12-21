import { createHmac } from "node:crypto";
import type { Batch, PullRequest, RepairHandoffPayload } from "../types.js";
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

export interface GitHubClient {
  getPullRequest(owner: string, repo: string, number: number): Promise<PullRequest>;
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
}

export interface GitHubPrIdentity {
  number: number;
  nodeId: string;
}

export interface GitHubHybridAdapterOptions {
  owner: string;
  repo: string;
  client: GitHubClient;
  resolvePrIdentity: (prId: string) => GitHubPrIdentity;
}

export class GitHubHybridGitProvider implements GitProvider {
  private readonly owner: string;
  private readonly repo: string;
  private readonly client: GitHubClient;
  private readonly resolvePrIdentity: (prId: string) => GitHubPrIdentity;

  constructor(options: GitHubHybridAdapterOptions) {
    this.owner = options.owner;
    this.repo = options.repo;
    this.client = options.client;
    this.resolvePrIdentity = options.resolvePrIdentity;
  }

  public async getPullRequest(id: string): Promise<PullRequest> {
    const { number } = this.resolvePrIdentity(id);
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
    const numbers = prIds.map((id) => this.resolvePrIdentity(id).number);
    return this.client.createIntegrationBranch(this.owner, this.repo, baseSha, numbers);
  }

  public async mergeBatch(targetBranch: string, batch: Batch): Promise<void> {
    if (!this.client.mergeBranch) {
      throw new Error("GitHubClient.mergeBranch is required when running in standalone mergeMode");
    }
    await this.client.mergeBranch(this.owner, this.repo, targetBranch, batch.integrationBranch);
  }

  public async enqueueNativeMergeQueue(prIds: string[]): Promise<void> {
    for (const prId of prIds) {
      const { nodeId } = this.resolvePrIdentity(prId);
      await this.client.enqueuePullRequestInMergeQueue(nodeId);
    }
  }

  public async deleteBranch(branch: string): Promise<void> {
    await this.client.deleteRef(this.owner, this.repo, `heads/${branch}`);
  }
}

export interface FetchGitHubClientOptions {
  apiBaseUrl?: string;
  graphqlUrl?: string;
  getInstallationToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
}

/**
 * Dependency-free REST + GraphQL GitHub client backed by standard `fetch`.
 */
export class FetchGitHubClient implements GitHubClient {
  private readonly apiBaseUrl: string;
  private readonly graphqlUrl: string;
  private readonly getInstallationToken: () => Promise<string>;
  private readonly fetchImpl: typeof fetch;
  public createIntegrationBranch?: GitHubClient["createIntegrationBranch"];
  public mergeBranch?: GitHubClient["mergeBranch"];

  constructor(options: FetchGitHubClientOptions) {
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.graphqlUrl = options.graphqlUrl ?? `${this.apiBaseUrl}/graphql`;
    this.getInstallationToken = options.getInstallationToken;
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

  public async getPullRequest(owner: string, repo: string, number: number): Promise<PullRequest> {
    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${String(number)}`,
      { headers: await this.headers() },
    );
    if (!res.ok) {
      throw new Error(`GitHub getPullRequest failed with HTTP ${String(res.status)}`);
    }
    const data = (await res.json()) as {
      number: number;
      mergeable: boolean | null;
      updated_at: string;
      head: { ref: string; sha: string };
      base: { sha: string };
    };

    const commitRes = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits/${encodeURIComponent(data.head.sha)}`,
      { headers: await this.headers() },
    );
    if (!commitRes.ok) {
      throw new Error(`GitHub getCommit failed with HTTP ${String(commitRes.status)}`);
    }
    const commitData = (await commitRes.json()) as { tree: { sha: string } };

    return {
      id: `pr-${String(data.number)}`,
      number: data.number,
      headBranch: data.head.ref,
      headSha: data.head.sha,
      treeSha: commitData.tree.sha,
      baseSha: data.base.sha,
      priority: 0,
      hasMergeConflict: data.mergeable === false,
      requiredChecksPassed: true,
      humanApproved: false,
      botApproved: false,
      updatedAt: data.updated_at,
    };
  }

  public async getBranchSha(owner: string, repo: string, branch: string): Promise<string> {
    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeURIComponent(branch)}`,
      { headers: await this.headers() },
    );
    if (!res.ok) {
      throw new Error(`GitHub getBranchSha failed with HTTP ${String(res.status)}`);
    }
    const data = (await res.json()) as { object: { sha: string } };
    return data.object.sha;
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
    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs/${ref}`,
      {
        method: "DELETE",
        headers: await this.headers(),
      },
    );
    if (!res.ok && res.status !== 404 && res.status !== 422) {
      throw new Error(`GitHub deleteRef failed with HTTP ${String(res.status)}`);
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

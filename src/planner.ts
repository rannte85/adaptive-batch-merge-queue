import type { PrStateRecord, PullRequest, QueueConfig } from "./types.js";

export interface ReadinessResult {
  ready: boolean;
  reason?: string;
}

export interface CandidateItem {
  pr: PullRequest;
  record: PrStateRecord;
}

export function evaluateReadiness(
  pr: PullRequest,
  config: Pick<QueueConfig, "approvalPolicy">,
): ReadinessResult {
  if (pr.hasMergeConflict) {
    return { ready: false, reason: "merge_conflict" };
  }
  if (!pr.requiredChecksPassed) {
    return { ready: false, reason: "checks_not_passed" };
  }
  if (config.approvalPolicy === "human_only" && !pr.humanApproved) {
    return { ready: false, reason: "human_approval_required" };
  }
  if (config.approvalPolicy === "standard" && !pr.humanApproved && !pr.botApproved) {
    return { ready: false, reason: "approval_required" };
  }
  // approvalPolicy === "checks_only" relies on requiredChecksPassed (and optional --label gate) for solo-owner repos where GitHub blocks self-approval
  return { ready: true };
}

export function sortCandidates(items: readonly CandidateItem[]): CandidateItem[] {
  return [...items].sort((a, b) => {
    const prioA = a.pr.priority + a.record.priorityBoost;
    const prioB = b.pr.priority + b.record.priorityBoost;
    if (prioB !== prioA) {
      return prioB - prioA;
    }
    const timeA = Date.parse(a.pr.updatedAt);
    const timeB = Date.parse(b.pr.updatedAt);
    if (!Number.isNaN(timeA) && !Number.isNaN(timeB) && timeA !== timeB) {
      return timeA - timeB;
    }
    if (a.pr.updatedAt !== b.pr.updatedAt) {
      return a.pr.updatedAt.localeCompare(b.pr.updatedAt);
    }
    return a.pr.number - b.pr.number;
  });
}

export function selectNextBatch(
  candidates: readonly CandidateItem[],
  maxBatchSize: number,
): string[] {
  const limit = Math.max(1, Math.min(candidates.length, maxBatchSize));
  return candidates.slice(0, limit).map((item) => item.pr.id);
}

import { describe, expect, it } from "vitest";
import {
  createQueueConfig,
  evaluateReadiness,
  selectNextBatch,
  sortCandidates,
  type PrStateRecord,
  type PullRequest,
} from "../src/index.js";

function makePr(id: string, num: number, overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    id,
    number: num,
    headBranch: `feat/${id}`,
    headSha: `sha-${id}`,
    treeSha: `tree-${id}`,
    baseSha: "base-1",
    priority: 0,
    hasMergeConflict: false,
    requiredChecksPassed: true,
    humanApproved: true,
    botApproved: false,
    updatedAt: `2026-01-01T00:0${String(num)}:00.000Z`,
    ...overrides,
  };
}

function makeRecord(prId: string, priorityBoost = 0): PrStateRecord {
  return {
    prId,
    state: "ENQUEUED",
    priorityBoost,
    retryCount: 0,
    flakyRetryCount: 0,
    lastFailedChecks: [],
    updatedAt: 1_000,
  };
}

describe("planner", () => {
  it("blocks bot-only approved PRs under human_only approvalPolicy even when CI is green", () => {
    const humanOnlyCfg = createQueueConfig({ approvalPolicy: "human_only" });
    const standardCfg = createQueueConfig({ approvalPolicy: "standard" });
    const botApprovedOnly = makePr("pr-1", 1, { humanApproved: false, botApproved: true });

    expect(evaluateReadiness(botApprovedOnly, humanOnlyCfg)).toEqual({
      ready: false,
      reason: "human_approval_required",
    });
    expect(evaluateReadiness(botApprovedOnly, standardCfg)).toEqual({
      ready: true,
    });
    const checksOnlyCfg = createQueueConfig({ approvalPolicy: "checks_only" });
    const selfAuthoredNoReview = makePr("pr-solo", 5, { humanApproved: false, botApproved: false });
    expect(evaluateReadiness(selfAuthoredNoReview, checksOnlyCfg)).toEqual({
      ready: true,
    });
  });

  it("rejects merge conflicts and unverified required checks", () => {
    const cfg = createQueueConfig({ approvalPolicy: "standard" });

    expect(evaluateReadiness(makePr("pr-c", 2, { hasMergeConflict: true }), cfg)).toEqual({
      ready: false,
      reason: "merge_conflict",
    });
    expect(evaluateReadiness(makePr("pr-u", 3, { requiredChecksPassed: false }), cfg)).toEqual({
      ready: false,
      reason: "checks_not_passed",
    });
    expect(
      evaluateReadiness(makePr("pr-n", 4, { humanApproved: false, botApproved: false }), cfg),
    ).toEqual({
      ready: false,
      reason: "approval_required",
    });
  });

  it("sorts by (priority + priorityBoost) descending with FIFO updatedAt ascending tie-breaker", () => {
    const candidates = [
      {
        pr: makePr("pr-late", 3, { priority: 10, updatedAt: "2026-01-01T00:09:00.000Z" }),
        record: makeRecord("pr-late", 0),
      },
      {
        pr: makePr("pr-early", 1, { priority: 10, updatedAt: "2026-01-01T00:01:00.000Z" }),
        record: makeRecord("pr-early", 0),
      },
      {
        pr: makePr("pr-bisected", 2, { priority: 0, updatedAt: "2026-01-01T00:05:00.000Z" }),
        record: makeRecord("pr-bisected", 1000),
      },
    ];

    const sorted = sortCandidates(candidates);
    expect(sorted.map((c) => c.pr.id)).toEqual(["pr-bisected", "pr-early", "pr-late"]);
    expect(selectNextBatch(sorted, 2)).toEqual(["pr-bisected", "pr-early"]);
  });
});

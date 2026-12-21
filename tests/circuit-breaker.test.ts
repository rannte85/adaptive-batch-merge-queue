import { describe, expect, it } from "vitest";
import {
  createQueueConfig,
  decideSinglePrFailure,
  type CiResult,
  type PrStateRecord,
} from "../src/index.js";

function makeRecord(overrides: Partial<PrStateRecord> = {}): PrStateRecord {
  return {
    prId: "pr-10",
    state: "TESTING",
    priorityBoost: 0,
    retryCount: 0,
    flakyRetryCount: 0,
    lastFailedChecks: [],
    updatedAt: 1_000,
    ...overrides,
  };
}

describe("circuit-breaker", () => {
  const config = createQueueConfig({
    maxRetriesPerPr: 2,
    flakyRetryLimit: 1,
  });

  it("schedules flaky_retry when CI reports flaky and flakyRetryCount is under limit", () => {
    const flakyCi: CiResult = {
      runId: "run-1",
      status: "flaky",
      failedCheckNames: ["ci/e2e"],
      durationMs: 50_000,
    };

    const action = decideSinglePrFailure(makeRecord({ flakyRetryCount: 0 }), flakyCi, config);
    expect(action).toEqual({
      kind: "flaky_retry",
      nextFlakyRetryCount: 1,
    });
  });

  it("falls through to quarantine_repair once flakyRetryLimit is exhausted", () => {
    const flakyCi: CiResult = {
      runId: "run-2",
      status: "flaky",
      failedCheckNames: ["ci/e2e"],
      durationMs: 50_000,
    };

    const action = decideSinglePrFailure(
      makeRecord({ flakyRetryCount: 1, retryCount: 0 }),
      flakyCi,
      config,
    );
    expect(action).toEqual({
      kind: "quarantine_repair",
      nextRetryCount: 1,
    });
  });

  it("quarantines within maxRetriesPerPr and escalates to human when budget is exhausted", () => {
    const failCi: CiResult = {
      runId: "run-3",
      status: "failed",
      failedCheckNames: ["ci/unit"],
      durationMs: 40_000,
    };

    expect(decideSinglePrFailure(makeRecord({ retryCount: 1 }), failCi, config)).toEqual({
      kind: "quarantine_repair",
      nextRetryCount: 2,
    });

    expect(decideSinglePrFailure(makeRecord({ retryCount: 2 }), failCi, config)).toEqual({
      kind: "escalate_human",
      nextRetryCount: 3,
      reason: "retry_budget_exhausted",
    });
  });
});

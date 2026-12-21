import type { CiResult, PrStateRecord, QueueConfig } from "./types.js";

export type FailureAction =
  | { kind: "flaky_retry"; nextFlakyRetryCount: number }
  | { kind: "quarantine_repair"; nextRetryCount: number }
  | { kind: "escalate_human"; nextRetryCount: number; reason: string };

export function decideSinglePrFailure(
  record: PrStateRecord,
  ciResult: CiResult,
  config: QueueConfig,
): FailureAction {
  if (ciResult.status === "flaky" && record.flakyRetryCount < config.flakyRetryLimit) {
    return {
      kind: "flaky_retry",
      nextFlakyRetryCount: record.flakyRetryCount + 1,
    };
  }

  const nextRetryCount = record.retryCount + 1;
  if (nextRetryCount <= config.maxRetriesPerPr) {
    return {
      kind: "quarantine_repair",
      nextRetryCount,
    };
  }

  return {
    kind: "escalate_human",
    nextRetryCount,
    reason: "retry_budget_exhausted",
  };
}

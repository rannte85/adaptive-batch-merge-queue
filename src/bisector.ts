export interface BisectionSplit {
  left: string[];
  right: string[];
}

export const BISECTION_PRIORITY_BOOST = 1000;

export function splitBatch(prIds: readonly string[]): BisectionSplit {
  if (prIds.length < 2) {
    throw new RangeError(`Cannot bisect a batch with fewer than 2 PRs (received ${String(prIds.length)})`);
  }
  const mid = Math.ceil(prIds.length / 2);
  return {
    left: prIds.slice(0, mid),
    right: prIds.slice(mid),
  };
}

export interface SiblingInferenceContext {
  parentPrIds: readonly string[];
  parentBaseSha: string;
  currentBaseSha: string;
  leftPrIds: readonly string[];
  rightPrIds: readonly string[];
  leftPassed: boolean;
  inferEnabled: boolean;
}

/**
 * When a 2-PR parent batch fails deterministically on `parentBaseSha` and its 1-PR `left`
 * half passes on the same `baseSha`, returns the single `right` PR ID as the inferred culprit
 * so the engine can quarantine/escalate it without wasting an extra CI run.
 */
export function inferSiblingCulprit(ctx: SiblingInferenceContext): string | null {
  if (!ctx.inferEnabled) {
    return null;
  }
  if (!ctx.leftPassed) {
    return null;
  }
  if (ctx.parentBaseSha !== ctx.currentBaseSha) {
    return null;
  }
  if (ctx.parentPrIds.length !== 2 || ctx.leftPrIds.length !== 1 || ctx.rightPrIds.length !== 1) {
    return null;
  }
  return ctx.rightPrIds[0] ?? null;
}

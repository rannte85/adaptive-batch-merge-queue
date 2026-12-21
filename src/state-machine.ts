import { InvalidTransitionError, type PrLifecycleState } from "./types.js";

export const ALLOWED_TRANSITIONS: Record<PrLifecycleState, readonly PrLifecycleState[]> = {
  WAITING: ["ENQUEUED", "ESCALATED"],
  ENQUEUED: ["BATCHED", "WAITING"],
  BATCHED: ["TESTING", "ENQUEUED", "WAITING", "MERGING_NATIVE", "MERGED"],
  TESTING: [
    "BISECTING",
    "ENQUEUED",
    "WAITING",
    "QUARANTINED",
    "ESCALATED",
    "MERGING_NATIVE",
    "MERGED",
  ],
  BISECTING: ["BATCHED", "ENQUEUED", "QUARANTINED", "ESCALATED"],
  QUARANTINED: ["WAITING", "ESCALATED"],
  ESCALATED: ["WAITING"],
  MERGING_NATIVE: ["MERGED", "ESCALATED", "QUARANTINED"],
  MERGED: [],
};

export function canTransition(from: PrLifecycleState, to: PrLifecycleState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertTransition(
  prId: string,
  from: PrLifecycleState,
  to: PrLifecycleState,
): void {
  if (!canTransition(from, to)) {
    throw new InvalidTransitionError(prId, from, to);
  }
}

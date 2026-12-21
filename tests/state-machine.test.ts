import { describe, expect, it } from "vitest";
import {
  ALLOWED_TRANSITIONS,
  InvalidTransitionError,
  assertTransition,
  canTransition,
  type PrLifecycleState,
} from "../src/index.js";

describe("state-machine", () => {
  it("allows every documented valid transition", () => {
    for (const [from, targets] of Object.entries(ALLOWED_TRANSITIONS) as Array<
      [PrLifecycleState, readonly PrLifecycleState[]]
    >) {
      for (const to of targets) {
        expect(canTransition(from, to)).toBe(true);
        expect(() => assertTransition("pr-1", from, to)).not.toThrow();
      }
    }
  });

  it("treats MERGED as a strict terminal state", () => {
    expect(ALLOWED_TRANSITIONS.MERGED).toEqual([]);
    const allStates = Object.keys(ALLOWED_TRANSITIONS) as PrLifecycleState[];
    for (const target of allStates) {
      expect(canTransition("MERGED", target)).toBe(false);
      expect(() => assertTransition("pr-99", "MERGED", target)).toThrow(InvalidTransitionError);
    }
  });

  it("throws InvalidTransitionError with prId, from, and to metadata on illegal jump", () => {
    expect(() => assertTransition("pr-42", "WAITING", "MERGED")).toThrowError(InvalidTransitionError);
    try {
      assertTransition("pr-42", "ENQUEUED", "QUARANTINED");
      expect.unreachable("Expected InvalidTransitionError");
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidTransitionError);
      const typed = err as InvalidTransitionError;
      expect(typed.prId).toBe("pr-42");
      expect(typed.from).toBe("ENQUEUED");
      expect(typed.to).toBe("QUARANTINED");
    }
  });
});

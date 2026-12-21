import { describe, expect, it } from "vitest";
import { inferSiblingCulprit, splitBatch } from "../src/index.js";

describe("bisector", () => {
  it("follows the exact 6 -> [3,3] -> [2,1] -> [1,1] adaptive split progression", () => {
    const s6 = splitBatch(["p1", "p2", "p3", "p4", "p5", "p6"]);
    expect(s6).toEqual({ left: ["p1", "p2", "p3"], right: ["p4", "p5", "p6"] });

    const s3 = splitBatch(s6.right);
    expect(s3).toEqual({ left: ["p4", "p5"], right: ["p6"] });

    const s2 = splitBatch(s3.left);
    expect(s2).toEqual({ left: ["p4"], right: ["p5"] });
  });

  it("throws RangeError if splitBatch is called with fewer than 2 PRs", () => {
    expect(() => splitBatch(["only-one"])).toThrow(RangeError);
    expect(() => splitBatch([])).toThrow(RangeError);
  });

  it("infers the single right culprit only when a 2-PR parent's 1-PR left half passes on identical baseSha", () => {
    expect(
      inferSiblingCulprit({
        parentPrIds: ["p4", "p5"],
        parentBaseSha: "base-1",
        currentBaseSha: "base-1",
        leftPrIds: ["p4"],
        rightPrIds: ["p5"],
        leftPassed: true,
        inferEnabled: true,
      }),
    ).toBe("p5");

    // Disabled flag
    expect(
      inferSiblingCulprit({
        parentPrIds: ["p4", "p5"],
        parentBaseSha: "base-1",
        currentBaseSha: "base-1",
        leftPrIds: ["p4"],
        rightPrIds: ["p5"],
        leftPassed: true,
        inferEnabled: false,
      }),
    ).toBeNull();

    // Base SHA advanced mid-bisection
    expect(
      inferSiblingCulprit({
        parentPrIds: ["p4", "p5"],
        parentBaseSha: "base-1",
        currentBaseSha: "base-2",
        leftPrIds: ["p4"],
        rightPrIds: ["p5"],
        leftPassed: true,
        inferEnabled: true,
      }),
    ).toBeNull();

    // Left also failed (both could be broken or left alone was broken)
    expect(
      inferSiblingCulprit({
        parentPrIds: ["p4", "p5"],
        parentBaseSha: "base-1",
        currentBaseSha: "base-1",
        leftPrIds: ["p4"],
        rightPrIds: ["p5"],
        leftPassed: false,
        inferEnabled: true,
      }),
    ).toBeNull();
  });
});

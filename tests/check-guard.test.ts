import { describe, expect, it } from "vitest";
import {
  CheckNameCollisionError,
  ControllableClock,
  InMemoryCiProvider,
  InMemoryGitProvider,
  InMemoryNotifier,
  InMemoryRepairDispatcher,
  InMemoryStateStore,
  QueueEngine,
  createQueueConfig,
  validateCheckNames,
} from "../src/index.js";

describe("check-guard", () => {
  it("passes when required check names and manual workflow job names are disjoint", () => {
    expect(() =>
      validateCheckNames(
        ["ci/merge-group-verify", "ci/lint"],
        ["manual/debug-check-do-not-protect", "manual/nightly-bench"],
      ),
    ).not.toThrow();
  });

  it("detects exact, case-insensitive, and whitespace-padded collisions", () => {
    try {
      validateCheckNames(
        ["  CI/Merge-Group-Verify ", "ci/unit-tests"],
        ["ci/merge-group-verify", "  CI/UNIT-TESTS  "],
      );
      expect.unreachable("Expected CheckNameCollisionError");
    } catch (err) {
      expect(err).toBeInstanceOf(CheckNameCollisionError);
      const typed = err as CheckNameCollisionError;
      expect(typed.collisions).toEqual(["ci/merge-group-verify", "ci/unit-tests"]);
    }
  });

  it("fails fast in QueueEngine constructor when check names collide", () => {
    const clock = new ControllableClock();
    const config = createQueueConfig({
      requiredCheckNames: ["ci/protected-gate"],
      manualWorkflowJobNames: ["CI/PROTECTED-GATE"],
    });

    expect(
      () =>
        new QueueEngine({
          config,
          envFingerprint: "fp-1",
          git: new InMemoryGitProvider(),
          ci: new InMemoryCiProvider(),
          store: new InMemoryStateStore(clock.now),
          repair: new InMemoryRepairDispatcher(),
          notifier: new InMemoryNotifier(),
          clock: clock.now,
        }),
    ).toThrow(CheckNameCollisionError);
  });
});

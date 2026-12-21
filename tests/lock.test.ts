import { describe, expect, it } from "vitest";
import {
  ControllableClock,
  InMemoryLockManager,
  InMemoryStateStore,
  LockUnavailableError,
  withPrLock,
} from "../src/index.js";

describe("lock", () => {
  it("supports re-entrant acquisition by same owner and blocks competing writers until expiry", () => {
    const locks = new InMemoryLockManager();

    expect(locks.acquire("pr-1", "worker-a", 1_000, 500)).toBe(true);
    expect(locks.acquire("pr-1", "worker-b", 1_200, 500)).toBe(false);
    // Re-entrant lease extension by worker-a
    expect(locks.acquire("pr-1", "worker-a", 1_300, 500)).toBe(true);
    expect(locks.acquire("pr-1", "worker-b", 1_600, 500)).toBe(false);

    // At t=1800 existing lease (1300 + 500 = 1800) expires -> worker-b steals cleanly
    expect(locks.acquire("pr-1", "worker-b", 1_800, 500)).toBe(true);
  });

  it("prevents a stale owner from releasing a lock stolen by a newer owner", () => {
    const locks = new InMemoryLockManager();
    expect(locks.acquire("pr-2", "slow-worker", 1_000, 100)).toBe(true);
    expect(locks.acquire("pr-2", "fast-worker", 1_200, 500)).toBe(true);

    // Slow worker finishes late and calls release — MUST NOT delete fast-worker's active lock!
    locks.release("pr-2", "slow-worker");
    expect(locks.inspect("pr-2")?.owner).toBe("fast-worker");
    expect(locks.acquire("pr-2", "third-worker", 1_300, 500)).toBe(false);

    locks.release("pr-2", "fast-worker");
    expect(locks.inspect("pr-2")).toBeUndefined();
  });

  it("always releases lock in finally block when withPrLock callback throws", async () => {
    const clock = new ControllableClock(5_000);
    const store = new InMemoryStateStore(clock.now);

    await expect(
      withPrLock(store, "pr-7", "owner-1", 10_000, async () => {
        await expect(
          withPrLock(store, "pr-7", "owner-2", 10_000, async () => "never"),
        ).rejects.toThrow(LockUnavailableError);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    // Lock was released in finally, so owner-2 can acquire immediately
    const res = await withPrLock(store, "pr-7", "owner-2", 10_000, async () => "ok");
    expect(res).toBe("ok");
  });
});

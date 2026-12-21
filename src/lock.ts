import type { StateStore } from "./adapters/interfaces.js";
import { LockUnavailableError, type LockRecord } from "./types.js";

export class InMemoryLockManager {
  private readonly locks = new Map<string, LockRecord>();

  public acquire(prId: string, owner: string, nowMs: number, ttlMs: number): boolean {
    const existing = this.locks.get(prId);
    if (!existing || existing.expiresAt <= nowMs || existing.owner === owner) {
      this.locks.set(prId, {
        prId,
        owner,
        expiresAt: nowMs + Math.max(1, ttlMs),
      });
      return true;
    }
    return false;
  }

  public release(prId: string, owner: string): void {
    const existing = this.locks.get(prId);
    if (existing && existing.owner === owner) {
      this.locks.delete(prId);
    }
  }

  public inspect(prId: string): LockRecord | undefined {
    const existing = this.locks.get(prId);
    return existing ? { ...existing } : undefined;
  }
}

export async function withPrLock<T>(
  store: Pick<StateStore, "acquireLock" | "releaseLock">,
  prId: string,
  owner: string,
  ttlMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  const acquired = await store.acquireLock(prId, owner, ttlMs);
  if (!acquired) {
    throw new LockUnavailableError(prId, owner);
  }
  try {
    return await fn();
  } finally {
    await store.releaseLock(prId, owner);
  }
}

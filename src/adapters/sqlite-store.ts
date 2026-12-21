import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

const nodeRequire = createRequire(import.meta.url);
function loadDatabaseSync(): typeof DatabaseSyncType {
  const mod = nodeRequire("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType };
  return mod.DatabaseSync;
}
import type {
  Batch,
  EngineRuntimeSnapshot,
  PrLifecycleState,
  PrStateRecord,
  TreeCacheEntry,
} from "../types.js";
import type { StateStore } from "./interfaces.js";

export interface SqliteStateStoreOptions {
  dbPath: string;
  clock?: () => number;
}

/**
 * Zero-dependency persistent `StateStore` powered by Node 22+ built-in `node:sqlite`.
 * Persists PR state records, batches, identical-tree SHA pass cache, single-writer PR locks,
 * and active bisection / flaky-retry queue state across restarts and cron invocations.
 */
export class SqliteStateStore implements StateStore {
  private readonly db: DatabaseSyncType;
  private readonly clock: () => number;

  constructor(options: SqliteStateStoreOptions) {
    if (options.dbPath !== ":memory:") {
      mkdirSync(dirname(options.dbPath), { recursive: true });
    }
    const DatabaseSyncCtor = loadDatabaseSync();
    this.db = new DatabaseSyncCtor(options.dbPath);
    this.clock = options.clock ?? Date.now;
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS pr_states (
        pr_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pr_states_state ON pr_states(state);

      CREATE TABLE IF NOT EXISTS batches (
        batch_id TEXT PRIMARY KEY,
        target_branch TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_batches_active ON batches(target_branch, status);

      CREATE TABLE IF NOT EXISTS tree_cache (
        cache_key TEXT PRIMARY KEY,
        cached_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pr_locks (
        pr_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runtime_state (
        singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
        updated_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
    `);
  }

  public close(): void {
    this.db.close();
  }

  public async getState(prId: string): Promise<PrStateRecord | null> {
    const row = this.db
      .prepare("SELECT payload_json FROM pr_states WHERE pr_id = ?")
      .get(prId) as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as PrStateRecord) : null;
  }

  public async saveState(record: PrStateRecord): Promise<void> {
    const payload = JSON.stringify(record);
    this.db
      .prepare(
        `INSERT INTO pr_states (pr_id, state, updated_at, payload_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(pr_id) DO UPDATE SET
           state = excluded.state,
           updated_at = excluded.updated_at,
           payload_json = excluded.payload_json`,
      )
      .run(record.prId, record.state, record.updatedAt, payload);
  }

  public async listByState(state: PrLifecycleState): Promise<PrStateRecord[]> {
    const rows = this.db
      .prepare("SELECT payload_json FROM pr_states WHERE state = ? ORDER BY updated_at ASC")
      .all(state) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as PrStateRecord);
  }

  public async listAllStates(): Promise<PrStateRecord[]> {
    const rows = this.db
      .prepare("SELECT payload_json FROM pr_states ORDER BY pr_id ASC")
      .all() as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as PrStateRecord);
  }

  public async saveBatch(batch: Batch): Promise<void> {
    const payload = JSON.stringify(batch);
    this.db
      .prepare(
        `INSERT INTO batches (batch_id, target_branch, status, created_at, payload_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(batch_id) DO UPDATE SET
           target_branch = excluded.target_branch,
           status = excluded.status,
           payload_json = excluded.payload_json`,
      )
      .run(batch.id, batch.targetBranch, batch.status, batch.createdAt, payload);
  }

  public async getBatch(batchId: string): Promise<Batch | null> {
    const row = this.db
      .prepare("SELECT payload_json FROM batches WHERE batch_id = ?")
      .get(batchId) as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as Batch) : null;
  }

  public async listActiveBatches(targetBranch: string): Promise<Batch[]> {
    const rows = this.db
      .prepare(
        `SELECT payload_json FROM batches
         WHERE target_branch = ? AND status IN ('PENDING', 'TESTING')
         ORDER BY created_at ASC`,
      )
      .all(targetBranch) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as Batch);
  }

  public async getCachedTreeResult(cacheKey: string): Promise<TreeCacheEntry | null> {
    const row = this.db
      .prepare("SELECT payload_json FROM tree_cache WHERE cache_key = ?")
      .get(cacheKey) as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as TreeCacheEntry) : null;
  }

  public async setCachedTreeResult(cacheKey: string, entry: TreeCacheEntry): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO tree_cache (cache_key, cached_at, payload_json)
         VALUES (?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           cached_at = excluded.cached_at,
           payload_json = excluded.payload_json`,
      )
      .run(cacheKey, entry.cachedAt, JSON.stringify(entry));
  }

  public async acquireLock(prId: string, owner: string, ttlMs: number): Promise<boolean> {
    const now = this.clock();
    const expiresAt = now + Math.max(1, ttlMs);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare("SELECT owner, expires_at FROM pr_locks WHERE pr_id = ?")
        .get(prId) as { owner: string; expires_at: number } | undefined;

      if (!existing || existing.expires_at <= now || existing.owner === owner) {
        this.db
          .prepare(
            `INSERT INTO pr_locks (pr_id, owner, expires_at)
             VALUES (?, ?, ?)
             ON CONFLICT(pr_id) DO UPDATE SET
               owner = excluded.owner,
               expires_at = excluded.expires_at`,
          )
          .run(prId, owner, expiresAt);
        this.db.exec("COMMIT");
        return true;
      }

      this.db.exec("COMMIT");
      return false;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public async releaseLock(prId: string, owner: string): Promise<void> {
    this.db.prepare("DELETE FROM pr_locks WHERE pr_id = ? AND owner = ?").run(prId, owner);
  }

  public async getRuntimeSnapshot(): Promise<EngineRuntimeSnapshot | null> {
    const row = this.db
      .prepare("SELECT payload_json FROM runtime_state WHERE singleton_id = 1")
      .get() as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as EngineRuntimeSnapshot) : null;
  }

  public async saveRuntimeSnapshot(snapshot: EngineRuntimeSnapshot): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO runtime_state (singleton_id, updated_at, payload_json)
         VALUES (1, ?, ?)
         ON CONFLICT(singleton_id) DO UPDATE SET
           updated_at = excluded.updated_at,
           payload_json = excluded.payload_json`,
      )
      .run(this.clock(), JSON.stringify(snapshot));
  }
}

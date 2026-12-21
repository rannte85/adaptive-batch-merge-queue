import type { QueueMetrics } from "./types.js";

export function createInitialMetrics(): QueueMetrics {
  return {
    enqueuedTotal: 0,
    mergedTotal: 0,
    batchesCreated: 0,
    batchesSucceeded: 0,
    bisectionsTriggered: 0,
    ciCacheHits: 0,
    ciCacheMisses: 0,
    estimatedCiMsSaved: 0,
    staleRunsCancelled: 0,
    flakyRetries: 0,
    autoRecoveredCount: 0,
    humanInterventionCount: 0,
  };
}

export interface PersistedMetricsState {
  metrics: QueueMetrics;
  autoRecoveryCandidates: string[];
  humanEscalatedHistory: string[];
}

/**
 * Maintains honest operational metrics where automated recovery (`autoRecoveredCount`)
 * is strictly disjoint from human escalations (`humanInterventionCount`).
 */
export class MetricsTracker {
  private counters: QueueMetrics = createInitialMetrics();
  private readonly autoRecoveryCandidates = new Set<string>();
  private readonly humanEscalatedHistory = new Set<string>();

  public hydrate(state: PersistedMetricsState): void {
    this.counters = { ...state.metrics };
    this.autoRecoveryCandidates.clear();
    for (const id of state.autoRecoveryCandidates) {
      this.autoRecoveryCandidates.add(id);
    }
    this.humanEscalatedHistory.clear();
    for (const id of state.humanEscalatedHistory) {
      this.humanEscalatedHistory.add(id);
    }
  }

  public exportState(): PersistedMetricsState {
    return {
      metrics: { ...this.counters },
      autoRecoveryCandidates: [...this.autoRecoveryCandidates],
      humanEscalatedHistory: [...this.humanEscalatedHistory],
    };
  }

  public recordEnqueued(): void {
    this.counters.enqueuedTotal += 1;
  }

  public recordBatchCreated(): void {
    this.counters.batchesCreated += 1;
  }

  public recordBatchSucceeded(): void {
    this.counters.batchesSucceeded += 1;
  }

  public recordBisection(): void {
    this.counters.bisectionsTriggered += 1;
  }

  public recordCacheHit(savedMs: number): void {
    this.counters.ciCacheHits += 1;
    this.counters.estimatedCiMsSaved += Math.max(0, savedMs);
  }

  public recordCacheMiss(): void {
    this.counters.ciCacheMisses += 1;
  }

  public recordStaleRunCancelled(): void {
    this.counters.staleRunsCancelled += 1;
  }

  public recordFlakyRetry(prIds: readonly string[]): void {
    this.counters.flakyRetries += 1;
    for (const prId of prIds) {
      if (!this.humanEscalatedHistory.has(prId)) {
        this.autoRecoveryCandidates.add(prId);
      }
    }
  }

  public markAutoRepairDispatched(prId: string): void {
    if (!this.humanEscalatedHistory.has(prId)) {
      this.autoRecoveryCandidates.add(prId);
    }
  }

  public recordHumanEscalation(prId: string): void {
    this.autoRecoveryCandidates.delete(prId);
    this.humanEscalatedHistory.add(prId);
    this.counters.humanInterventionCount += 1;
  }

  public recordMerged(prIds: readonly string[]): void {
    this.counters.mergedTotal += prIds.length;
    for (const prId of prIds) {
      if (this.autoRecoveryCandidates.has(prId) && !this.humanEscalatedHistory.has(prId)) {
        this.counters.autoRecoveredCount += 1;
      }
      this.autoRecoveryCandidates.delete(prId);
      this.humanEscalatedHistory.delete(prId);
    }
  }

  public snapshot(): QueueMetrics {
    return { ...this.counters };
  }
}

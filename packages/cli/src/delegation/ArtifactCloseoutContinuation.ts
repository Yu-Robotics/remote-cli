import type { DelegationCloseoutIssue } from './DelegationManager';

export const ARTIFACT_CLOSEOUT_BACKOFF = { initialMs: 1_000, maxMs: 30_000 } as const;

export interface ArtifactCloseoutBudget {
  maxAttemptsPerObligation: number;
  maxTotalContinuations: number;
}

export interface CloseoutSnapshot {
  quarantined: DelegationCloseoutIssue[];
  manual: DelegationCloseoutIssue[];
  actionable: DelegationCloseoutIssue[];
}

const statusPriority: Record<DelegationCloseoutIssue['status'], number> = {
  pending: 0, recovery: 1, unavailable: 2, 'manual-recovery': 3, 'workspace-quarantined': 4,
};

/** Request-local pacing and monotonic attempt debt; task identity never changes with status. */
export class ArtifactCloseoutContinuation {
  private previous = new Set<string>();
  private delayMs = 0;
  private readonly attempts = new Map<string, number>();
  private totalContinuations = 0;

  constructor(private readonly budget: ArtifactCloseoutBudget = {
    maxAttemptsPerObligation: 2, maxTotalContinuations: 26,
  }) {}

  attemptsFor(taskId: string): number { return this.attempts.get(taskId) ?? 0; }

  partition(issues: readonly DelegationCloseoutIssue[]): CloseoutSnapshot {
    const unique = new Map<string, DelegationCloseoutIssue>();
    for (const issue of issues) {
      const previous = unique.get(issue.taskId);
      if (!previous || statusPriority[issue.status] > statusPriority[previous.status]) unique.set(issue.taskId, issue);
    }
    const snapshot: CloseoutSnapshot = { quarantined: [], manual: [], actionable: [] };
    for (const issue of unique.values()) {
      if (issue.status === 'workspace-quarantined') snapshot.quarantined.push(issue);
      else if (issue.status === 'manual-recovery') snapshot.manual.push(issue);
      else snapshot.actionable.push(issue);
    }
    return snapshot;
  }

  exhausted(issues: readonly DelegationCloseoutIssue[]): DelegationCloseoutIssue[] {
    return this.partition(issues).actionable.filter(issue => this.attemptsFor(issue.taskId) >= this.budget.maxAttemptsPerObligation);
  }

  totalLimitReached(): boolean { return this.totalContinuations >= this.budget.maxTotalContinuations; }

  /** Charge once at prompt construction, never on inspection, backoff, or execution retries. */
  recordOffered(issues: readonly DelegationCloseoutIssue[]): {
    batchMaxAttempt: number; totalContinuations: number; attemptsByTaskId: ReadonlyMap<string, number>;
  } {
    const { actionable, manual, quarantined } = this.partition(issues);
    if (!actionable.length || manual.length || quarantined.length) throw new Error('Only actionable artifacts can receive a closeout offer.');
    if (this.totalLimitReached() || this.exhausted(actionable).length) throw new Error('Artifact closeout allowance is exhausted.');
    const offered = new Map<string, number>();
    for (const issue of actionable) {
      const next = this.attemptsFor(issue.taskId) + 1;
      this.attempts.set(issue.taskId, next);
      offered.set(issue.taskId, next);
    }
    this.totalContinuations++;
    return { batchMaxAttempt: Math.max(...offered.values()), totalContinuations: this.totalContinuations, attemptsByTaskId: offered };
  }

  nextDelay(issues: readonly DelegationCloseoutIssue[]): number {
    const remaining = new Set(issues.map(issue => issue.taskId));
    const progressed = [...this.previous].some(id => !remaining.has(id));
    this.delayMs = !remaining.size || !this.previous.size || progressed ? 0
      : Math.min(this.delayMs ? this.delayMs * 2 : ARTIFACT_CLOSEOUT_BACKOFF.initialMs, ARTIFACT_CLOSEOUT_BACKOFF.maxMs);
    this.previous = remaining;
    return this.delayMs;
  }
}

/** Cancellation releases both the timer and listener before the caller settles. */
export function waitForArtifactCloseout(delayMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      reject(new Error('Artifact closeout continuation was cancelled'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

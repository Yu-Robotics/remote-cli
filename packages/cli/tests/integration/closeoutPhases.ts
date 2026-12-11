import { performance } from 'perf_hooks';

type PhaseEvent = { ordinal: number; phase: string; event: 'start' | 'complete' | 'failed' | 'timeout'; elapsedMs: number };

/** Observe real operations without replacing their promises or cancelling owned work. */
export class CloseoutPhases {
  readonly events: PhaseEvent[] = [];
  private readonly startedAt = performance.now();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private idle?: ReturnType<typeof setTimeout>;
  private ordinal = 0;
  private stopped = false;
  private failure?: Error;
  private reject!: (error: Error) => void;
  private readonly failed = new Promise<never>((_resolve, reject) => { this.reject = reject; });

  constructor(private readonly budgetMs: number, private readonly report: (event: PhaseEvent) => void) {
    // A phase may fail before wait() attaches. Keep that rejection observed.
    void this.failed.catch(() => undefined);
  }

  assertOpen(): void {
    if (this.failure) throw this.failure;
    if (this.stopped) throw new Error('Closeout fixture is draining');
  }

  start(phase: string, steps = 1): (failed?: boolean) => void {
    if (this.stopped) return () => undefined;
    const ordinal = ++this.ordinal;
    const emit = (event: PhaseEvent['event']) => {
      const receipt = { ordinal, phase, event, elapsedMs: Math.round(performance.now() - this.startedAt) };
      this.events.push(receipt); this.report(receipt);
    };
    emit('start'); this.progress();
    const timer = setTimeout(() => {
      emit('timeout'); this.fail(`Closeout phase exceeded ${steps * this.budgetMs}ms: ${phase} #${ordinal}`);
    }, steps * this.budgetMs);
    this.timers.add(timer);
    let ended = false;
    return (failed = false) => {
      if (ended) return;
      ended = true; clearTimeout(timer); this.timers.delete(timer);
      emit(failed ? 'failed' : 'complete'); this.progress();
    };
  }

  observe<T>(phase: string, action: () => Promise<T>, steps = 1): Promise<T> {
    const end = this.start(phase, steps);
    // No race here: the product still owns the actual pending operation and its
    // original outcome. Only the test waiter receives watchdog failures.
    try { return action().then(value => { end(); return value; }, error => { end(true); throw error; }); }
    catch (error) { end(true); throw error; }
  }

  wait<T>(original: Promise<T>): Promise<T> {
    this.progress();
    return Promise.race([original, this.failed]);
  }

  close(): void {
    this.stopped = true; clearTimeout(this.idle);
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  private fail(message: string): void {
    if (this.stopped) return;
    this.failure = new Error(message); this.close(); this.reject(this.failure);
  }

  private progress(): void {
    if (this.stopped) return;
    clearTimeout(this.idle);
    // Polling queued/running output does not call progress. A missing native
    // boundary or stalled continuation therefore cannot refresh this deadline.
    const last = this.events.at(-1);
    this.idle = setTimeout(() => this.fail(`Closeout made no phase progress within ${this.budgetMs}ms after ${last?.phase ?? 'request'} #${last?.ordinal ?? 0}`), this.budgetMs);
  }
}

/** Presentation only. Never include a prompt, output, workspace or session ID. */
export interface ActiveThread {
  id: string;
  name: string;
  status: 'running' | 'waiting';
}

/**
 * Backends can enter and leave input mode without emitting a progress callback.
 * Sample in-memory flags only during work. Each change replaces the entire
 * active set on the current socket, including an empty set on the last finish.
 */
export class ThreadActivity {
  private enabled = false;
  private last?: string;
  private timer?: NodeJS.Timeout;

  constructor(private readonly read: () => ActiveThread[],
    private readonly send: (frame: { type: 'thread_activity'; active: ActiveThread[] }) => boolean) {}

  configure(enabled: boolean): void {
    this.enabled = enabled;
    this.last = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (enabled) this.sample();
  }

  wake(): void {
    if (!this.enabled || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.sample();
    }, 1000);
    this.timer.unref?.();
  }

  sample(): void {
    if (!this.enabled) return;
    try {
      const active = this.read();
      const key = JSON.stringify(active);
      if (key !== this.last) {
        if (this.send({ type: 'thread_activity', active }) === false) return this.wake();
        this.last = key;
      }
      if (active.length) this.wake();
    } catch {
      // Optional display failures must not affect commands or their receipts.
      this.wake();
    }
  }
}

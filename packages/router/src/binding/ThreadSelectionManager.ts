import { plainDeviceLabel } from './DeviceLabels';
import { randomUUID } from 'crypto';
import type { BindingManager } from './BindingManager';
import type { ThreadSummary } from '../types';

/** A protocol catalog always contains the default thread and unique, bounded entries. */
export function isCompleteThreadCatalog(value: unknown): value is ThreadSummary[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100) return false;
  if (!Array.from(value).every(thread => thread && typeof thread.id === 'string' && thread.id.length > 0 && thread.id.length <= 200
    && typeof thread.name === 'string' && thread.name.length > 0 && thread.name.length <= 100
    && ['idle', 'running', 'error'].includes(thread.status))) return false;
  return new Set(value.map(thread => thread.id)).size === value.length
    && value.filter(thread => thread.name === 'default').length === 1;
}

export interface SelectionFence {
  openId: string;
  deviceId: string;
  revision: number;
  epoch: string;
  /** Only selected-route input depends on the saved preference at admission. */
  savedRevision?: number;
  switchPending?: boolean;
  switchEventHash?: string;
}

export type OriginFence = Pick<SelectionFence, 'openId' | 'deviceId' | 'epoch'>;

interface ThreadSelectionOptions {
  deviceLabel?(openId: string, deviceId: string): string;
  names(openId: string, deviceId: string, threadId: string): string | undefined;
  notify?(openId: string, text: string): Promise<unknown>;
}

/** Router-owned UI selection with per-user intent and per-device ownership fences. */
export class ThreadSelectionManager {
  private nextIntent = 0;
  private readonly revisions = new Map<string, number>();
  private readonly switches = new Map<string, number>();
  private readonly deliveries = new Map<number, { openId: string; hash: string }>();
  // Superseding a request cannot cancel a snapshot already admitted by the storage FIFO.
  private readonly saving = new Map<string, number>();
  private readonly epochs = new Map<string, string>();
  private readonly names = new Map<string, { threadId: string; name: string; epoch: string }>();

  constructor(private readonly bindings: BindingManager, private readonly options: ThreadSelectionOptions) {}

  private key(openId: string, deviceId: string): string { return JSON.stringify([openId, deviceId]); }
  private revision(openId: string): number { return this.revisions.get(openId) ?? 0; }
  private epoch(openId: string, deviceId: string): string {
    return this.epochs.get(this.key(openId, deviceId)) ?? this.bindings.getCardThreadEpoch(openId, deviceId);
  }

  capture(openId: string, deviceId: string): SelectionFence {
    return { openId, deviceId, revision: this.revision(openId), epoch: this.epoch(openId, deviceId) };
  }

  captureInput(openId: string, deviceId: string): SelectionFence {
    return { ...this.capture(openId, deviceId), savedRevision: this.bindings.getSelectionRevision(openId),
      switchPending: this.switches.has(openId) || this.saving.has(openId) };
  }

  isInputCurrent(fence: SelectionFence): boolean {
    return this.current(fence) && !fence.switchPending
      && (fence.savedRevision === undefined || fence.savedRevision === this.bindings.getSelectionRevision(fence.openId));
  }

  beginIntent(openId: string, deviceId: string, arrival?: number): SelectionFence {
    const revision = this.reserveIntent(openId, arrival);
    return this.intent(openId, deviceId, revision);
  }

  /** Order arrivals without granting an unverified card any selection authority. */
  orderIntent(): number { return ++this.nextIntent; }

  /** Order a delivered click before any asynchronous origin checks, without reserving a route. */
  async withDelivery<T>(openId: string, hash: string | undefined, run: (arrival: number) => Promise<T>): Promise<T> {
    const arrival = this.orderIntent();
    if (hash) this.deliveries.set(arrival, { openId, hash });
    try { return await run(arrival); }
    finally { this.deliveries.delete(arrival); }
  }

  reserveIntent(openId: string, revision = this.orderIntent()): number {
    if (revision > this.revision(openId)) {
      this.revisions.set(openId, revision);
      this.switches.delete(openId);
    }
    return revision;
  }

  beginSwitch(openId: string, deviceId: string, arrival = this.orderIntent()): SelectionFence {
    const fence = this.intent(openId, deviceId, this.reserveIntent(openId, arrival));
    if (this.current(fence)) this.switches.set(openId, fence.revision);
    return fence;
  }

  finishSwitch(fence: SelectionFence): void {
    if (this.switches.get(fence.openId) === fence.revision) this.switches.delete(fence.openId);
  }

  intent(openId: string, deviceId: string, revision: number): SelectionFence {
    return { openId, deviceId, revision, epoch: this.epoch(openId, deviceId) };
  }

  isCurrent(fence: SelectionFence): boolean { return this.current(fence); }

  isOwnershipCurrent(openId: string, deviceId: string, epoch: string): boolean {
    return !this.epochs.has(this.key(openId, deviceId)) && !!epoch && epoch === this.epoch(openId, deviceId);
  }

  captureOrigin(openId: string, deviceId: string): OriginFence {
    return { openId, deviceId, epoch: this.epoch(openId, deviceId) };
  }

  isOriginCurrent(fence: OriginFence): boolean {
    return this.isOwnershipCurrent(fence.openId, fence.deviceId, fence.epoch);
  }

  async invalidateDevice(openId: string, deviceId: string): Promise<void> {
    const key = this.key(openId, deviceId);
    const blocked = randomUUID();
    this.epochs.set(key, blocked);
    this.reserveIntent(openId);
    await this.bindings.invalidateDeviceCards(deviceId);
    if (this.epochs.get(key) === blocked) this.epochs.delete(key);
  }

  private current(fence: SelectionFence): boolean {
    return fence.revision === this.revision(fence.openId)
      && this.isOriginCurrent(fence);
  }

  async resolve(openId: string, deviceId: string): Promise<{ threadId: string; threadName: string } | undefined> {
    const selection = this.bindings.getThreadSelection(openId, deviceId);
    if (selection.status === 'invalid') {
      throw new Error('Saved thread selection is invalid. Select a thread again to repair it.');
    }
    if (selection.status === 'none') return undefined;
    const cached = this.names.get(this.key(openId, deviceId));
    return { threadId: selection.threadId,
      threadName: (cached?.threadId === selection.threadId && this.isOwnershipCurrent(openId, deviceId, cached.epoch) ? cached.name : undefined)
        ?? this.options.names(openId, deviceId, selection.threadId) ?? selection.threadId };
  }

  /**
   * Admission means a guarded snapshot write has begun. After that callback, a
   * fulfilled call confirms durability even if its routing fence is now stale;
   * rejection may represent an uncertain replacement. Callers must not undo it.
   */
  async select(openId: string, deviceId: string, threadId: string, threadName?: string,
    fence?: SelectionFence, current?: () => boolean, onCommitAdmitted?: () => void): Promise<'selected' | 'stale'> {
    if (fence && (fence.openId !== openId || fence.deviceId !== deviceId)) return 'stale';
    const intent = fence ?? this.beginIntent(openId, deviceId);
    const result = await this.commit(intent, threadId, current, onCommitAdmitted);
    if (result === 'selected' && threadName) this.names.set(this.key(openId, deviceId), { threadId, name: threadName, epoch: intent.epoch });
    return result;
  }

  async completeNew(fence: SelectionFence, threadId: string, current?: () => boolean): Promise<'selected' | 'stale'> {
    return this.commit(fence, threadId, current);
  }

  private async commit(fence: SelectionFence, threadId: string, current?: () => boolean,
    onCommitAdmitted?: () => void): Promise<'selected' | 'stale'> {
    const allowed = () => this.current(fence) && (!current || current());
    if (!allowed()) return 'stale';
    if ((await this.bindings.getDeviceBinding(fence.deviceId))?.openId !== fence.openId || !allowed()) return 'stale';
    try {
      // A crash after this save must not leave an earlier, still-pending delivery free to win on retry.
      const superseded = [...this.deliveries].filter(([order, item]) => order < fence.revision && item.openId === fence.openId)
        .map(([, item]) => item.hash);
      const committed = await this.bindings.selectDeviceThread(fence.openId, fence.deviceId, threadId, allowed, () => {
        this.saving.set(fence.openId, fence.revision);
        onCommitAdmitted?.();
      }, fence.switchEventHash, superseded);
      return committed ? 'selected' : 'stale';
    } finally {
      if (this.saving.get(fence.openId) === fence.revision) this.saving.delete(fence.openId);
    }
  }

  async observeCatalog(openId: string, deviceId: string, fence: OriginFence,
    threads: ThreadSummary[], current?: () => boolean): Promise<'none' | 'deleted' | 'stale' | 'failed'> {
    if (!isCompleteThreadCatalog(threads)) return 'none';
    if (fence.openId !== openId || fence.deviceId !== deviceId || !this.isOriginCurrent(fence) || current && !current()) return 'stale';
    const selection = this.bindings.getThreadSelection(openId, deviceId);
    if (selection.status !== 'valid') return 'none';
    const match = threads.find(thread => thread.id === selection.threadId);
    if (match) {
      this.names.set(this.key(openId, deviceId), { threadId: match.id, name: match.name, epoch: fence.epoch });
      return 'none';
    }
    return this.clearDeleted(openId, deviceId, fence, selection.threadId, current);
  }

  async handleMissingThread(openId: string, deviceId: string, fence: OriginFence,
    threadId: string, current?: () => boolean): Promise<'none' | 'deleted' | 'stale' | 'failed'> {
    const selection = this.bindings.getThreadSelection(openId, deviceId);
    if (selection.status !== 'valid' || selection.threadId !== threadId) return 'none';
    return this.clearDeleted(openId, deviceId, fence, threadId, current);
  }

  private async clearDeleted(openId: string, deviceId: string, fence: OriginFence,
    threadId: string, current?: () => boolean): Promise<'deleted' | 'stale' | 'failed'> {
    const allowed = () => fence.openId === openId && fence.deviceId === deviceId && this.isOriginCurrent(fence) && (!current || current());
    if (!allowed()) return 'stale';
    try {
      const cleared = await this.bindings.clearThreadSelection(openId, deviceId, threadId, allowed);
      if (!cleared || !allowed()) return 'stale';
      this.names.delete(this.key(openId, deviceId));
      const active = (await this.bindings.getActiveDevice(openId))?.deviceId === deviceId;
      const label = this.options.deviceLabel?.(openId, deviceId) ?? plainDeviceLabel(deviceId);
      await this.options.notify?.(openId,
        `${label}: The selected thread was deleted.${active ? ' Future messages will use default.' : ' This device will use default when selected.'} No message was replayed.`);
      return 'deleted';
    } catch {
      // Do not read around a fail-closed JsonStore after uncertain replacement.
      await this.options.notify?.(openId,
        'The selected thread could not be reset safely. Select a thread explicitly before sending more work.');
      return 'failed';
    }
  }
}

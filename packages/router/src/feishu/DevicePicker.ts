import { createHash, randomUUID } from 'crypto';
import type { BindingManager } from '../binding/BindingManager';
import type { DeviceBinding, UserBinding } from '../types';

export const devicePickerHeader = { title: { tag: 'plain_text', content: '📱 Device settings' }, template: 'blue' };
const TTL = 60 * 60_000;
const PAGE_SIZE = 5;
const EXPIRED = 'This device card has expired or its bindings changed. Reopen /device.';
/** Known pre-mutation outcomes can keep the current card usable. */
class RetryablePickerError extends Error {
  constructor(message: string, readonly toast = 'error') { super(message); }
}
interface Target { epoch: string; boundAt: number }
interface Offer { deviceId?: string; page?: number }
interface Card {
  token: string; owner: string; id?: string; expires: number; revision: number; page: number;
  selectionRevision: number; targets: Map<string, Target>; offers: Map<string, Offer>; busy?: Promise<string>;
}
export interface DevicePickerDependencies {
  bindings: BindingManager;
  label?(owner: string, deviceId: string): string | undefined;
  connection(deviceId: string): unknown | undefined;
  create(owner: string, elements: any[]): Promise<string | null>;
  patch(cardId: string, elements: any[]): Promise<boolean>;
  notify(owner: string, text: string): Promise<boolean>;
  beginSwitch(owner: string, deviceId: string): void;
  switched(owner: string, oldDeviceId: string | null, deviceId: string): Promise<void>;
}
const plain = (text: string, limit: number) => Array.from(text.replace(/[\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')).slice(0, limit).join('');
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\\`*_{}\[\]()!|#]/g, '\\$&');
const markdown = (content: string) => ({ tag: 'markdown', content });

/** Display-only hash; callbacks always use the exact ID in the offered server snapshot. */
export function devicePickerLabel(device: DeviceBinding): string {
  const suffix = createHash('sha256').update(device.deviceId).digest('hex').slice(0, 12);
  const name = plain(device.deviceName, 80).trim();
  return `${name && !['Device', 'Unknown Device'].includes(name) ? name : 'Device'} · ${suffix}`;
}

/** Ephemeral picker with separate selection and ownership authority. */
export class DevicePicker {
  private readonly cards = new Map<string, Card>();
  private readonly operations = new Set<Promise<unknown>>();
  private stopped = false;
  constructor(private readonly deps: DevicePickerDependencies) {}
  private track<T>(work: Promise<T>): Promise<T> {
    this.operations.add(work);
    void work.finally(() => this.operations.delete(work)).catch(() => {});
    return work;
  }
  private prune(): void {
    const owners = new Map<string, number>(); let count = 0;
    for (const [token, card] of [...this.cards].reverse()) {
      const owned = owners.get(card.owner) ?? 0;
      if (card.expires <= Date.now() || count >= 1000 || owned >= 20) this.cards.delete(token);
      else { count++; owners.set(card.owner, owned + 1); }
    }
  }
  private live(card: Card): boolean {
    return !this.stopped && this.cards.get(card.token) === card && card.expires > Date.now();
  }
  private snapshot(owner: string, binding: UserBinding | null): Map<string, Target> {
    return new Map((binding?.devices ?? []).map(device => [device.deviceId,
      { epoch: this.deps.bindings.getCardThreadEpoch(owner, device.deviceId), boundAt: device.boundAt }]));
  }
  private valid(card: Card, binding: UserBinding | null): boolean {
    return this.live(card) && card.selectionRevision === this.deps.bindings.getSelectionRevision(card.owner) && (binding?.devices.length ?? 0) === card.targets.size
      && (binding?.devices ?? []).every(device => {
        const target = card.targets.get(device.deviceId);
        return target && target.boundAt === device.boundAt && !!target.epoch
          && this.deps.bindings.getCardThreadEpoch(card.owner, device.deviceId) === target.epoch;
      });
  }
  private async read(card: Card): Promise<UserBinding | null> {
    const binding = await this.deps.bindings.getUserBinding(card.owner);
    if (!this.valid(card, binding)) throw new Error(EXPIRED);
    return binding;
  }
  open(owner: string): Promise<boolean> { return this.track(this.openCard(owner)); }
  private async openCard(owner: string): Promise<boolean> {
    if (this.stopped) return false;
    let card: Card | undefined;
    try {
      const binding = await this.deps.bindings.getUserBinding(owner);
      if (this.stopped) return false;
      card = { owner, token: randomUUID(), expires: Date.now() + TTL, revision: 0, page: 0,
        selectionRevision: this.deps.bindings.getSelectionRevision(owner), targets: this.snapshot(owner, binding), offers: new Map() };
      this.cards.set(card.token, card); this.prune();
      const id = await this.deps.create(owner, this.render(card, binding));
      if (typeof id !== 'string' || !id.trim()) throw new Error('Device card delivery could not be confirmed.');
      card.id = id;
      await this.read(card);
      return true;
    } catch {
      if (card) this.cards.delete(card.token);
      return false;
    }
  }
  private button(card: Card, label: string, offer: Offer, disabled = false, primary = false): any {
    const op = randomUUID();
    if (!disabled) card.offers.set(op, offer);
    return { tag: 'button', text: { tag: 'plain_text', content: label }, type: primary ? 'primary' : 'default', disabled,
      behaviors: [{ type: 'callback', value: { action: 'device_picker', id: card.token, rev: card.revision, op } }] };
  }
  private label(owner: string, device: DeviceBinding): string {
    return this.deps.label?.(owner, device.deviceId) ?? devicePickerLabel(device);
  }
  private render(card: Card, binding: UserBinding | null): any[] {
    card.offers.clear();
    const devices = binding?.devices ?? [], active = devices.find(device => device.deviceId === binding?.activeDeviceId);
    const pages = Math.max(1, Math.ceil(devices.length / PAGE_SIZE)); card.page = Math.min(card.page, pages - 1);
    const elements: any[] = [markdown(`**Current device:** ${active ? escape(this.label(card.owner, active)) : 'None'}\nChoose where future messages are sent. Status is a snapshot; Refresh checks again.`), { tag: 'hr' }];
    if (!devices.length) elements.push(markdown('No devices bound. Send /bind <binding-code> to add a device.'));
    for (const device of devices.slice(card.page * PAGE_SIZE, (card.page + 1) * PAGE_SIZE)) {
      const selected = device.deviceId === binding?.activeDeviceId, online = !!this.deps.connection(device.deviceId);
      elements.push(markdown(`**${selected ? '✓ ' : ''}${escape(this.label(card.owner, device))}**\n${online ? 'Online' : 'Offline · Connect the CLI before switching here.'}${selected ? ' · Selected' : ''}\nID: ${escape(plain(device.deviceId, 512))}${device.deviceId.length > 512 ? ' (truncated)' : ''}`),
        { tag: 'column_set', flex_mode: 'none', background_style: 'default', columns: [
          { tag: 'column', width: 'weighted', weight: 1, elements: [this.button(card, selected ? 'Selected' : 'Switch', { deviceId: device.deviceId }, selected || !online, selected)] },
        ] });
    }
    elements.push({ tag: 'hr' }, markdown(`Page ${card.page + 1} / ${pages} · ${devices.length} devices`),
      this.button(card, 'Refresh', { page: card.page }));
    if (card.page > 0) elements.push(this.button(card, 'Previous', { page: card.page - 1 }));
    if (card.page + 1 < pages) elements.push(this.button(card, 'Next', { page: card.page + 1 }));
    return elements;
  }
  /** Only one operation may own a card; old revisions cannot queue another switch. */
  click(owner: string, cardId: string, payload: unknown): Promise<string> {
    this.prune();
    const input = payload as { id?: string; rev?: number; op?: string } | null;
    const card = input && this.cards.get(input.id!);
    const offer = card?.offers.get(input?.op!);
    if (!card || card.owner !== owner || card.id !== cardId || !this.live(card)) {
      return Promise.reject(new Error(EXPIRED));
    }
    if (card.busy) return Promise.reject(new RetryablePickerError('This card is still processing. Wait for its update.', 'info'));
    if (!offer || input?.rev !== card.revision) return Promise.reject(new Error(EXPIRED));
    const work = this.perform(card, offer);
    card.busy = work;
    void work.finally(() => { if (card.busy === work) card.busy = undefined; }).catch(() => {});
    return this.track(work);
  }
  private async perform(card: Card, offer: Offer): Promise<string> {
    let saved = false, admitted = false, patchStarted = false, connectionChanged = false;
    try {
      let binding = await this.read(card);
      let label: string | undefined;
      if (offer.deviceId) {
        const id = offer.deviceId, target = card.targets.get(id)!;
        const connection = this.deps.connection(id);
        if (!connection) throw new RetryablePickerError('Device is offline. Refresh after reconnecting.');
        if (binding?.activeDeviceId === id) throw new RetryablePickerError('This device is already selected. Refresh the card.');
        const old = binding?.activeDeviceId ?? null;
        // The guard is also evaluated inside JsonStore's existing write FIFO.
        const current = () => {
          if (!this.valid(card, binding)) return false;
          if (this.deps.connection(id) !== connection) { connectionChanged = true; return false; }
          return true;
        };
        const result = await this.deps.bindings.switchActiveDevice(card.owner, id, target.epoch,
          () => { admitted = true; this.deps.beginSwitch(card.owner, id); }, {
            current,
            committed: (epochs, selectionRevision) => {
              card.selectionRevision = selectionRevision;
              saved = true;
              for (const [deviceId, snapshot] of card.targets) {
                const epoch = epochs.get(deviceId);
                if (epoch) snapshot.epoch = epoch;
              }
            },
          });
        if (!result) throw new Error(EXPIRED);
        await this.deps.switched(card.owner, old, id);
        binding = await this.read(card);
        label = this.label(card.owner, binding!.devices.find(device => device.deviceId === id)!);
      } else card.page = offer.page!;
      binding = await this.read(card);
      patchStarted = true;
      card.revision++;
      if (!await this.deps.patch(card.id!, this.render(card, binding))) throw new Error('Device card update could not be confirmed.');
      // External mutations during the network call retire this card; never renew them on Refresh.
      await this.read(card);
      return label ? `Selected ${label}. The device card is updated.` : 'Device list refreshed.';
    } catch (error) {
      if (!saved && !admitted && !patchStarted && (connectionChanged || error instanceof RetryablePickerError)) {
        try {
          await this.read(card);
          if (connectionChanged) error = new RetryablePickerError('Device connection changed. Refresh the card and try again.');
        } catch (ownershipError) { error = ownershipError; }
        if (error instanceof RetryablePickerError) throw error;
      }
      // A failed/ambiguous patch may already be visible. Reopen instead of replaying old controls.
      this.cards.delete(card.token);
      const message = error instanceof Error ? error.message : 'Device selection could not be confirmed.';
      throw new Error(saved ? `Selection was saved, but the card could not be confirmed. Reopen /device to check the current device. ${message}` : message);
    }
  }
  /** Return before Feishu's callback deadline; keep the original work and report its terminal outcome. */
  async callback(owner: string, cardId: string, payload: unknown): Promise<{ toast: { type: string; content: string } }> {
    const result = this.click(owner, cardId, payload).then(content => ({ type: 'success', content }),
      error => error instanceof RetryablePickerError ? { type: error.toast, content: error.message }
        : ({ type: 'error', content: error instanceof Error && /uncertain|reconcile/i.test(error.message)
        ? 'Bindings storage is uncertain. Router/store reinitialization is required before retrying.'
        : 'Device selection or card update could not be confirmed. Reopen /device to check before retrying.' }));
    let timer: NodeJS.Timeout | undefined;
    const fast = await Promise.race([result, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 1100); })]);
    clearTimeout(timer);
    if (fast) return { toast: fast };
    this.track(result.then(async outcome => {
      if (!this.stopped && !await this.deps.notify(owner, outcome.content)) throw new Error('Device selection follow-up was not delivered.');
    })).catch(() => {});
    return { toast: { type: 'info', content: 'Device selection is pending. Wait for the outcome or reopen /device to check; do not repeat the switch.' } };
  }
  async stop(): Promise<void> {
    this.stopped = true; this.cards.clear();
    while (this.operations.size) await Promise.allSettled([...this.operations]);
  }
}

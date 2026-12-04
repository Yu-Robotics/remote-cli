import { randomUUID } from 'crypto';
import type { WebSocket } from 'ws';
import { MAX_THREADS, type ThreadSummary } from '../types';
import type { BindingManager } from './BindingManager';
import { isCompleteThreadCatalog, type ThreadSelectionManager, type SelectionFence } from './ThreadSelectionManager';
import type { JsonStore } from '../storage/JsonStore';
import type { DevicePresentationStore } from '../storage/DevicePresentationStore';
import type { DeviceThreadCatalogStore, CatalogRequest, DeviceCatalogView } from '../storage/DeviceThreadCatalogStore';
import { sameLifetime, type BindingLifetime } from '../storage/DeviceMetadata';
import type { ConnectionHub, RegisteredConnection } from '../websocket/ConnectionHub';
import { escapeDeviceLabel, validateDeviceLabel } from './DeviceLabels';

interface Dependencies {
  store: JsonStore; bindings: BindingManager; selections: ThreadSelectionManager;
  display: DevicePresentationStore; catalog: DeviceThreadCatalogStore; hub: ConnectionHub;
  create(owner: string, elements: any[]): Promise<string | null>;
  patch(card: string, elements: any[]): Promise<unknown>;
  notify(owner: string, text: string): Promise<unknown>;
  command(owner: string, device: string, content: string, thread: ThreadSummary | undefined,
    intent: SelectionFence | undefined, current: () => boolean, receipt: boolean, knownThreadIds?: string[]): Promise<void>;
  menu(owner: string, device: string, thread: ThreadSummary): Promise<void>;
  canDelete(device: string): boolean;
  externalProbes?(owner?: string): number;
}
type Operation = 'overview' | 'detail' | 'refresh' | 'select' | 'new' | 'alias' | 'alias-save' | 'alias-clear'
  | 'manage' | 'clear' | 'delete' | 'confirm-clear' | 'confirm-delete' | 'abort' | 'menu';
interface Offer { op: Operation; binding?: BindingLifetime; threadId?: string; page?: number; receipt?: Promise<string> }
interface ManagerCard {
  owner: string; token: string; cardId?: string; expires: number; offers: Map<string, Offer>;
  device?: string; page: number; revision: number;
}
interface Shortcut { owner: string; binding: BindingLifetime; threadId: string; expires: number; receipt?: Promise<string> }
interface Probe {
  owner: string; device: string; route: RegisteredConnection; promise: Promise<ThreadSummary[]>;
  resolve(value: ThreadSummary[]): void; reject(error: Error): void; timer: NodeJS.Timeout;
  request?: CatalogRequest; id: string; started: boolean; processing?: boolean;
}
const TTL = 3_600_000;
const markdown = (content: string) => ({ tag: 'markdown', content });
const button = (text: string, value: object, disabled = false) => ({ tag: 'button', text: { tag: 'plain_text', content: text },
  type: 'default', disabled, behaviors: [{ type: 'callback', value }] });
export const managerOpener = () => button('All devices & threads', { action: 'thread_manager_open' });

/** Router-owned navigation. Tokens offer exact targets; catalogs and labels never grant authority. */
export class UnifiedThreadManager {
  private readonly cards = new Map<string, ManagerCard>();
  private readonly shortcuts = new Map<string, Shortcut>();
  private readonly probes = new Map<string, Probe>();
  private readonly operations = new Set<Promise<unknown>>();
  private readonly liveViews = new Map<string, { binding: BindingLifetime; route: RegisteredConnection; threads: ThreadSummary[]; observedAt: number }>();
  private stopped = false;
  constructor(private readonly deps: Dependencies) {}
  private track<T>(operation: Promise<T>): Promise<T> {
    this.operations.add(operation);
    void operation.finally(() => this.operations.delete(operation)).catch(() => {});
    return operation;
  }
  private trim<T extends { owner: string; expires: number }>(pool: Map<string, T>, cap: number, perUser: number): void {
    const counts = new Map<string, number>(); let total = 0;
    for (const [key, item] of [...pool].reverse()) {
      const count = counts.get(item.owner) ?? 0;
      if (item.expires <= Date.now() || total >= cap || count >= perUser) pool.delete(key);
      else { total++; counts.set(item.owner, count + 1); }
    }
  }
  private live(binding: BindingLifetime): boolean {
    return !this.stopped && sameLifetime(binding, this.deps.store.getBindingLifetime(binding.openId, binding.deviceId, 'card'));
  }
  private current(owner: string, route: RegisteredConnection): boolean {
    return !this.stopped && this.deps.hub.isBoundConnectionCurrent(route, owner, id => this.deps.store.getUserByDeviceId(id));
  }
  private key(owner: string, route: RegisteredConnection): string { return JSON.stringify([owner, route.deviceId, route.instance, route.generation]); }
  /** Coalesced, bounded, non-inference status probes. Queue time is also bounded. */
  inventory(owner: string, device: string): Promise<ThreadSummary[]> {
    const route = this.deps.hub.getRegisteredConnection(device);
    if (!route || !this.current(owner, route)) return Promise.reject(new Error('The original device is offline.'));
    const key = this.key(owner, route), existing = this.probes.get(key);
    if (existing) return existing.promise;
    if (this.probes.size >= 100 || [...this.probes.values()].filter(p => p.owner === owner).length >= 20) {
      return Promise.reject(new Error('Thread inventory is busy. Refresh shortly.'));
    }
    let resolve!: Probe['resolve'], reject!: Probe['reject'];
    const promise = new Promise<ThreadSummary[]>((yes, no) => { resolve = yes; reject = no; });
    const probe: Probe = { owner, device, route, promise, resolve, reject, id: randomUUID(), started: false,
      timer: setTimeout(() => this.finish(key, undefined, 'Thread inventory timed out. Refresh to retry.'), 2000) };
    probe.timer.unref?.();
    this.probes.set(key, probe); this.pump();
    return promise;
  }
  activeProbes(owner?: string): number { return [...this.probes.values()].filter(p => p.started && (!owner || p.owner === owner)).length; }
  resumeProbes(): void { this.pump(); }
  private pump(): void {
    if (this.stopped) return;
    let active = (this.deps.externalProbes?.() ?? 0) + [...this.probes.values()].filter(p => p.started).length;
    const owners = new Map<string, number>();
    for (const p of this.probes.values()) if (p.started) owners.set(p.owner, (owners.get(p.owner) ?? 0) + 1);
    for (const [key, p] of this.probes) {
      if (active >= 4) break;
      if (p.started || (owners.get(p.owner) ?? 0) + (this.deps.externalProbes?.(p.owner) ?? 0) >= 2) continue;
      if (!this.current(p.owner, p.route)) { this.finish(key, undefined, 'Device connection changed.'); continue; }
      p.started = true; active++; owners.set(p.owner, (owners.get(p.owner) ?? 0) + 1);
      p.request = this.deps.catalog.begin(p.owner, p.device, p.route, () => this.current(p.owner, p.route));
      void this.deps.hub.sendToDevice(p.device, { type: 'status', messageId: p.id, timestamp: Date.now() })
        .then(sent => { if (!sent) this.finish(key, undefined, 'Device connection changed.'); }, () => this.finish(key, undefined, 'Status request failed.'));
    }
  }
  private finish(key: string, value?: ThreadSummary[], error = 'Thread inventory is unavailable.'): void {
    const p = this.probes.get(key); if (!p) return;
    clearTimeout(p.timer); this.probes.delete(key);
    if (value) p.resolve(value);
    else { if (p.request) this.deps.catalog.unavailable(p.request); p.reject(new Error(error)); }
    this.pump();
  }
  response(device: string, socket: WebSocket, message: any): Promise<boolean> {
    return this.track(this.acceptResponse(device, socket, message));
  }
  private async acceptResponse(device: string, socket: WebSocket, message: any): Promise<boolean> {
    const entry = [...this.probes].find(([, p]) => p.device === device && p.id === message.messageId);
    if (!entry) return false;
    const [key, p] = entry;
    if (p.processing || p.route.socket !== socket || !this.current(p.owner, p.route)) return true;
    p.processing = true;
    const threads = message.status?.threads;
    if (!isCompleteThreadCatalog(threads)) { this.finish(key); return true; }
    const binding = this.deps.store.getBindingLifetime(p.owner, device, 'card');
    // Optional persistence may fail; this correlated live response still verifies existence.
    if (p.request) await this.deps.catalog.accept(p.request, threads).catch(() => false);
    if (this.probes.get(key) !== p || !this.current(p.owner, p.route) || !binding || !this.live(binding)) return true;
    const viewKey = JSON.stringify([p.owner, device]);
    this.liveViews.delete(viewKey);
    this.liveViews.set(viewKey, { binding, route: p.route, threads: threads.map(({ id, name, status, backend, workspaceName }) =>
      ({ id, name, status, backend, workspaceName })), observedAt: Date.now() });
    const counts = new Map<string, number>(); let total = 0;
    for (const [id, view] of [...this.liveViews].reverse()) {
      const count = counts.get(view.binding.openId) ?? 0;
      if (!this.live(view.binding) || total >= 10000 || count >= 100) this.liveViews.delete(id);
      else { total++; counts.set(view.binding.openId, count + 1); }
    }
    await this.deps.selections.observeCatalog(p.owner, device, binding, threads,
      () => this.probes.get(key) === p && this.current(p.owner, p.route)).catch(() => {});
    this.finish(key, threads); return true;
  }
  private view(owner: string, device: string): DeviceCatalogView {
    const route = this.deps.hub.getRegisteredConnection(device);
    const persisted = this.deps.catalog.view(owner, device, route);
    const live = this.liveViews.get(JSON.stringify([owner, device]));
    if (this.deps.catalog.available || !live || !this.live(live.binding)) return persisted;
    const fresh = route && this.current(owner, live.route) && Date.now() - live.observedAt <= 30000;
    return { state: !route ? 'offline' : fresh ? 'complete' : 'unknown', stale: !fresh,
      threads: live.threads, observedAt: live.observedAt };
  }
  disconnect(device: string): void {
    for (const [key, p] of this.probes) if (p.device === device) this.finish(key, undefined, 'Device disconnected.');
  }
  private offer(card: ManagerCard, text: string, offer: Offer, disabled = false): any {
    const id = randomUUID(); card.offers.set(id, offer);
    while (card.offers.size > 300) card.offers.delete(card.offers.keys().next().value!);
    return button(text, { action: 'thread_manager', token: card.token, op: id }, disabled);
  }
  open(owner: string, device?: string): Promise<void> { return this.track(this.openCard(owner, device)); }
  private async openCard(owner: string, device?: string): Promise<void> {
    if (this.stopped) return;
    const card: ManagerCard = { owner, token: randomUUID(), expires: Date.now() + TTL, offers: new Map(), device, page: 0, revision: 0 };
    this.cards.set(card.token, card); this.trim(this.cards, 1000, 20);
    const elements = await this.render(card);
    if (!this.validCard(card)) return;
    try {
      card.cardId = await this.deps.create(owner, elements) ?? undefined;
      if (!card.cardId) throw new Error('Could not open device controls. Retry /thread.');
    } catch (error) {
      this.cards.delete(card.token);
      throw error;
    }
    this.refresh(card);
  }
  private validCard(card: ManagerCard): boolean { return !this.stopped && this.cards.get(card.token) === card && card.expires > Date.now(); }
  private async render(card: ManagerCard): Promise<any[]> {
    const devices = await this.deps.bindings.getUserDevices(card.owner);
    const active = await this.deps.bindings.getActiveDevice(card.owner);
    const selected = active ? this.deps.bindings.getThreadSelection(card.owner, active.deviceId) : undefined;
    const selectedName = active && selected?.status === 'valid'
      ? this.view(card.owner, active.deviceId).threads?.find(thread => thread.id === selected.threadId)?.name ?? selected.threadId : undefined;
    const target = active ? `${this.deps.display.label(card.owner, active.deviceId)} / ${escapeDeviceLabel(selectedName ?? (selected?.status === 'invalid' ? 'Invalid selection' : 'default'))}` : 'No device selected';
    const elements = [markdown(`**Devices & threads**\nSend next to: ${target}\nObserved at: ${new Date().toISOString()}`)];
    if (card.device) {
      const binding = this.deps.store.getBindingLifetime(card.owner, card.device, 'card');
      if (!binding) { card.device = undefined; return this.render(card); }
      const route = this.deps.hub.getRegisteredConnection(card.device);
      const view = this.view(card.owner, card.device);
      elements.push(markdown(`**${this.deps.display.label(card.owner, card.device)}**\nSelector: ${escapeDeviceLabel(this.deps.display.get(card.owner, card.device)?.suffix ?? card.device)}\n${view.state === 'offline' ? 'offline' : `online · ${view.state}`}${view.stale ? ' · cached inventory is stale' : ''}${view.observedAt ? `\nInventory received: ${new Date(view.observedAt).toISOString()}` : '\nInventory not yet known.'}`));
      elements.push(this.offer(card, 'All devices', { op: 'overview', page: 0 }), this.offer(card, 'Refresh', { op: 'refresh', binding }),
        this.offer(card, '+ New', { op: 'new', binding }, !route || !view.stale && (view.threads?.length ?? 0) >= MAX_THREADS),
        this.offer(card, 'Edit alias', { op: 'alias', binding }), this.offer(card, 'Clear alias', { op: 'alias-clear', binding }));
      const threads = view.threads ?? [], pages = Math.max(1, Math.ceil(threads.length / 10));
      card.page = Math.min(card.page, pages - 1);
      for (const thread of threads.slice(card.page * 10, card.page * 10 + 10)) {
        const chosen = active?.deviceId === card.device && (selected?.status === 'valid' ? selected.threadId === thread.id : selected?.status === 'none' && thread.name === 'default');
        elements.push(markdown(`${chosen ? '✓ ' : ''}${escapeDeviceLabel(thread.name)} · ${thread.status}`),
          this.offer(card, 'Select', { op: 'select', binding, threadId: thread.id }, !route),
          this.offer(card, 'Manage', { op: 'manage', binding, threadId: thread.id }, !route));
      }
      this.pages(card, elements, pages, binding);
    } else {
      const pages = Math.max(1, Math.ceil(devices.length / 5)); card.page = Math.min(card.page, pages - 1);
      if (!devices.length) elements.push(markdown('No bound devices. Use /bind with a CLI binding code.'));
      for (const device of devices.slice(card.page * 5, card.page * 5 + 5)) {
        const binding = this.deps.store.getBindingLifetime(card.owner, device.deviceId, 'card'); if (!binding) continue;
        const view = this.view(card.owner, device.deviceId);
        elements.push(markdown(`**${this.deps.display.label(card.owner, device.deviceId)}** · ${view.state === 'offline' ? 'offline' : `online · ${view.state}`}${view.stale ? ' · stale/unknown' : ''}${view.observedAt ? `\nInventory received: ${new Date(view.observedAt).toISOString()}` : '\nInventory not yet known.'}`),
          this.offer(card, 'Threads & device', { op: 'detail', binding, page: 0 }));
      }
      elements.push(this.offer(card, 'Refresh', { op: 'refresh' })); this.pages(card, elements, pages);
    }
    return elements;
  }
  private pages(card: ManagerCard, elements: any[], pages: number, binding?: BindingLifetime): void {
    elements.push(markdown(`Page ${card.page + 1} / ${pages}`));
    if (card.page > 0) elements.push(this.offer(card, 'Previous', { op: binding ? 'detail' : 'overview', binding, page: card.page - 1 }));
    if (card.page + 1 < pages) elements.push(this.offer(card, 'Next', { op: binding ? 'detail' : 'overview', binding, page: card.page + 1 }));
  }
  private refresh(card: ManagerCard): void {
    const revision = card.revision;
    this.track((async () => {
      const devices = card.device ? [card.device] : (await this.deps.bindings.getUserDevices(card.owner)).slice(card.page * 5, card.page * 5 + 5).map(d => d.deviceId);
      // Repair missed allocations off the render/ack path; uncertain stores stay fenced.
      if (this.deps.display.available) for (const device of devices) {
        if (!this.validCard(card)) return;
        if (!this.deps.display.get(card.owner, device)) await this.deps.display.allocateBinding(card.owner, device);
      }
      await Promise.allSettled(devices.filter(id => this.deps.hub.getRegisteredConnection(id)).map(id => this.inventory(card.owner, id)));
      if (this.validCard(card) && card.revision === revision && card.cardId) {
        const elements = await this.render(card);
        if (this.validCard(card) && card.revision === revision) await this.deps.patch(card.cardId, elements);
      }
    })()).catch(() => {
      if (this.validCard(card)) this.track(this.deps.notify(card.owner, 'Device controls could not be refreshed. Retry /thread.')).catch(() => {});
    });
  }
  /** Acknowledgement never waits indefinitely for probes, storage or Feishu. */
  async acknowledge(owner: string, operation: Promise<string>, current = () => !this.stopped): Promise<string> {
    const work = this.track(operation);
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([work, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 1100); })]);
    if (timer) clearTimeout(timer);
    if (outcome !== undefined) return outcome;
    this.track(work.then(async text => { if (current()) await this.deps.notify(owner, text); }, async error => {
      if (current()) await this.deps.notify(owner, error instanceof Error ? error.message : 'Thread operation failed. Reopen /thread.');
    })).catch(() => {});
    return 'Verification is pending. The confirmed outcome will follow; do not repeat the action.';
  }
  async select(binding: BindingLifetime, threadId: string, originCurrent = () => true): Promise<string> {
    if (!this.live(binding) || !originCurrent()) throw new Error('This target expired. Reopen /thread.');
    const fence = this.deps.selections.beginIntent(binding.openId, binding.deviceId);
    const route = this.deps.hub.getRegisteredConnection(binding.deviceId);
    if (!route) throw new Error('The original device is offline.');
    const threads = await this.inventory(binding.openId, binding.deviceId), target = threads.find(t => t.id === threadId);
    if (!target) throw new Error('This thread no longer exists. Refresh the original device.');
    const current = () => this.live(binding) && originCurrent() && this.current(binding.openId, route);
    const result = await this.deps.selections.select(binding.openId, binding.deviceId, target.id, target.name, fence, current);
    if (result !== 'selected') throw new Error('A newer selection or connection superseded this request.');
    const lifetime = this.deps.store.getBindingLifetime(binding.openId, binding.deviceId, 'schedule');
    if (lifetime) this.track(this.deps.display.recordRecent(lifetime, target.id)).catch(() => {});
    return `Saved target: ${this.deps.display.label(binding.openId, binding.deviceId, 'plain')} / ${target.name}. Confirmed at ${new Date().toISOString()}.`;
  }
  async newThread(binding: BindingLifetime, originCurrent = () => true): Promise<string> {
    if (!this.live(binding) || !originCurrent()) throw new Error('This target expired. Reopen /thread.');
    const intent = this.deps.selections.beginIntent(binding.openId, binding.deviceId);
    const route = this.deps.hub.getRegisteredConnection(binding.deviceId);
    if (!route) throw new Error('The original device is offline.');
    const threads = await this.inventory(binding.openId, binding.deviceId);
    const current = () => this.live(binding) && originCurrent() && this.current(binding.openId, route) && this.deps.selections.isCurrent(intent);
    if (!current()) throw new Error('New thread selection was superseded.');
    if (threads.length >= MAX_THREADS) throw new Error('This device has reached its thread limit.');
    await this.deps.command(binding.openId, binding.deviceId, '/thread new', undefined, intent, current, false, threads.map(thread => thread.id));
    return `Creating a thread on ${this.deps.display.label(binding.openId, binding.deviceId, 'plain')}.`;
  }
  callbackCurrent(owner: string, cardId: string, payload: any): () => boolean {
    if (payload?.action === 'thread_manager_open') return () => !this.stopped;
    if (payload?.action === 'thread_remote') {
      const item = this.shortcuts.get(payload.token);
      return () => !!item && item.owner === owner && this.shortcuts.get(payload.token) === item
        && item.expires > Date.now() && this.live(item.binding);
    }
    const card = this.cards.get(payload?.token), offer = card?.offers.get(payload?.op);
    return () => !!card && !!offer && card.owner === owner && card.cardId === cardId && this.validCard(card)
      && (!offer.binding || this.live(offer.binding));
  }
  async action(owner: string, cardId: string, payload: any, form?: any): Promise<string> {
    this.trim(this.cards, 1000, 20);
    const card = this.cards.get(payload?.token), offer = card?.offers.get(payload?.op);
    if (!card || card.owner !== owner || card.cardId !== cardId || !offer || !this.validCard(card)
      || offer.binding && !this.live(offer.binding)) throw new Error('This control expired. Reopen /thread.');
    const mutation = ['select', 'new', 'alias-save', 'alias-clear', 'confirm-clear', 'confirm-delete', 'abort'].includes(offer.op);
    if (mutation && offer.receipt) return offer.receipt;
    // Invalid input has not admitted a write and must not consume the form's receipt.
    if (offer.op === 'alias-save') validateDeviceLabel(form?.device_alias);
    const operation = this.perform(card, offer, form);
    if (mutation) offer.receipt = operation;
    return this.track(operation);
  }
  private async perform(card: ManagerCard, offer: Offer, form: any): Promise<string> {
    const binding = offer.binding, current = () => this.validCard(card) && (!binding || this.live(binding));
    let revision = card.revision;
    const patch = async (elements: any[]) => { if (current() && card.revision === revision && card.cardId) await this.deps.patch(card.cardId, elements); };
    const nextView = () => { if (card.revision !== revision) return false; revision = ++card.revision; return true; };
    if (offer.op === 'select') return this.select(binding!, offer.threadId!, current);
    if (offer.op === 'new') return this.newThread(binding!, current);
    if (offer.op === 'alias-save' || offer.op === 'alias-clear') {
      const life = this.deps.store.getBindingLifetime(card.owner, binding!.deviceId, 'schedule');
      if (!life || !current()) throw new Error('Binding changed. Reopen /thread.');
      const alias = offer.op === 'alias-clear' ? null : form?.device_alias;
      if (!await this.deps.display.setAlias(life, alias, current)) throw new Error('Alias was not saved. Reopen /thread.');
      if (nextView()) await patch(await this.render(card)); return 'Device alias saved.';
    }
    if (offer.op === 'alias') {
      if (!nextView()) return 'A newer manager view is open.';
      await patch([markdown(`Alias for **${this.deps.display.label(card.owner, binding!.deviceId)}** (1–48 plain characters)`),
        { tag: 'form', name: 'alias_form', elements: [{ tag: 'input', name: 'device_alias', placeholder: { tag: 'plain_text', content: 'Device alias' }, required: true },
          { ...this.offer(card, 'Save alias', { op: 'alias-save', binding }), name: 'save', form_action_type: 'submit' }] },
        this.offer(card, 'Cancel', { op: 'detail', binding, page: card.page })]);
      return 'Enter a device alias.';
    }
    if (['manage', 'clear', 'delete', 'confirm-clear', 'confirm-delete', 'abort', 'menu'].includes(offer.op)) {
      const route = this.deps.hub.getRegisteredConnection(binding!.deviceId);
      if (!route) throw new Error('The original device is offline.');
      const threads = await this.inventory(card.owner, binding!.deviceId), thread = threads.find(t => t.id === offer.threadId);
      const live = () => current() && this.current(card.owner, route);
      if (!thread || !live()) throw new Error('The original thread or connection changed. Refresh the device.');
      if (offer.op === 'manage') {
        if (!nextView()) return 'A newer manager view is open.';
        const actions: Operation[] = ['clear', 'abort', 'menu'];
        if (this.deps.canDelete(binding!.deviceId) && thread.name !== 'default') actions.push('delete');
        await patch([markdown(`**${this.deps.display.label(card.owner, binding!.deviceId)} / ${escapeDeviceLabel(thread.name)}**`),
          ...actions.map(op => this.offer(card, op === 'menu' ? 'Command menu' : op, { op, binding, threadId: thread.id })), managerOpener()]);
        return 'Thread management opened.';
      }
      if (offer.op === 'clear' || offer.op === 'delete') {
        if (!nextView()) return 'A newer manager view is open.';
        await patch([markdown(`Confirm ${offer.op}: **${this.deps.display.label(card.owner, binding!.deviceId)} / ${escapeDeviceLabel(thread.name)}**\n${offer.op === 'clear' ? 'Starts a fresh conversation and clears thread schedules under the CLI safety checks.' : 'Deletes this exact thread only if the CLI ownership, activity and history checks permit it.'}`),
          this.offer(card, `Confirm ${offer.op}`, { op: offer.op === 'clear' ? 'confirm-clear' : 'confirm-delete', binding, threadId: thread.id }), managerOpener()]);
        return 'Review the target-specific confirmation.';
      }
      if (offer.op === 'menu') { await this.deps.menu(card.owner, binding!.deviceId, thread); return 'Command menu opened.'; }
      if (offer.op === 'confirm-delete' && !this.deps.canDelete(binding!.deviceId)) throw new Error('This CLI requires the explicit /thread delete command.');
      const command = offer.op === 'abort' ? '/abort' : offer.op === 'confirm-clear' ? '/clear' : `/thread delete ${thread.name}`;
      await this.deps.command(card.owner, binding!.deviceId, command, thread, undefined, live, offer.op === 'confirm-delete');
      return `${offer.op === 'abort' ? 'Abort' : offer.op === 'confirm-clear' ? 'Clear' : 'Delete'} sent to ${this.deps.display.label(card.owner, binding!.deviceId, 'plain')} / ${thread.name}.`;
    }
    if (!nextView()) return 'A newer manager view is open.';
    if (offer.op === 'overview') { card.device = undefined; card.page = offer.page ?? 0; }
    if (offer.op === 'detail') { card.device = binding!.deviceId; card.page = offer.page ?? 0; }
    await patch(await this.render(card)); this.refresh(card); return 'Thread manager refreshed.';
  }
  recent(owner: string, sourceDevice: string): any[] {
    this.trim(this.shortcuts, 2500, 50);
    return this.deps.display.recent(owner).filter(r => r.deviceId !== sourceDevice).slice(0, 2).flatMap(r => {
      const binding = this.deps.store.getBindingLifetime(owner, r.deviceId, 'card'); if (!binding) return [];
      const token = randomUUID(); this.shortcuts.set(token, { owner, binding, threadId: r.threadId, expires: Date.now() + TTL });
      this.trim(this.shortcuts, 2500, 50);
      const selected = this.deps.store.getDeviceThreadSelection(owner, r.deviceId);
      const thread = this.view(owner, r.deviceId).threads?.find(item => item.id === r.threadId);
      const chosen = this.deps.store.getUserBinding(owner)?.activeDeviceId === r.deviceId
        && (selected.status === 'valid' ? selected.threadId === r.threadId : selected.status === 'none' && thread?.name === 'default');
      const route = this.deps.hub.getRegisteredConnection(r.deviceId);
      return [{ ...button(`${chosen ? '✓ ' : ''}${this.deps.display.label(owner, r.deviceId, 'plain')} / ${thread?.name ?? r.threadId}`,
        { action: 'thread_remote', token }, !route || !this.current(owner, route)), type: chosen ? 'primary' : 'default' }];
    });
  }
  shortcut(owner: string, token: string): Promise<string> {
    this.trim(this.shortcuts, 2500, 50);
    const item = this.shortcuts.get(token);
    if (!item || item.owner !== owner || !this.live(item.binding)) return Promise.reject(new Error('This shortcut expired. Reopen /thread.'));
    return item.receipt ??= this.track(this.select(item.binding, item.threadId));
  }
  async stop(): Promise<void> {
    this.stopped = true;
    for (const [key] of this.probes) this.finish(key, undefined, 'Router stopped. Reopen /thread after reconnecting.');
    this.cards.clear(); this.shortcuts.clear(); this.liveViews.clear();
    while (this.operations.size) await Promise.allSettled([...this.operations]);
  }
}

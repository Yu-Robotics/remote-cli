import { THREADS_PER_PAGE, buttonRows, packButtonRuns, threadButtonLabel, orderThreadsForDisplay, threadsForQuickSwitch, newThreadPresentation } from '../feishu/ThreadButtonLayout';
import { adaptiveDeviceLayout, withinCardBudget } from './AdaptiveDeviceLayout';
import { randomUUID } from 'crypto';
import type { WebSocket } from 'ws';
import { MAX_THREADS, type ThreadSummary } from '../types';
import type { BindingManager } from './BindingManager';
import { isCompleteThreadCatalog, type ThreadSelectionManager, type SelectionFence } from './ThreadSelectionManager';
import type { JsonStore } from '../storage/JsonStore';
import { CARD_THREAD_TTL_MS } from '../storage/CardThreadState';
import { selectionId, type ThreadSelectionCards } from '../storage/ThreadSelectionCards';
import type { DevicePresentationStore } from '../storage/DevicePresentationStore';
import type { DeviceThreadCatalogStore, CatalogRequest, DeviceCatalogView } from '../storage/DeviceThreadCatalogStore';
import { sameLifetime, type BindingLifetime } from '../storage/DeviceMetadata';
import type { ConnectionHub, RegisteredConnection } from '../websocket/ConnectionHub';
import { escapeDeviceLabel, validateDeviceLabel } from './DeviceLabels';
import { parseThreadActivity, threadActivityRow, type ActiveThread } from '../feishu/ThreadActivity';

interface Dependencies {
  store: JsonStore; bindings: BindingManager; selections: ThreadSelectionManager;
  selectionCards?: ThreadSelectionCards;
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
type Operation = 'expand' | 'collapse' | 'offline' | 'overview' | 'detail' | 'refresh' | 'select' | 'new' | 'alias' | 'alias-save' | 'alias-clear'
  | 'manage' | 'clear' | 'delete' | 'confirm-clear' | 'confirm-delete' | 'abort' | 'menu';
interface Offer { revision?: number; outcomeRevision?: number; op: Operation; binding?: BindingLifetime; threadId?: string; page?: number; receipt?: Promise<string> }
interface ActivitySlot { binding: BindingLifetime; index: number }
interface ActivityLayout { elements: any[]; slots: ActivitySlot[]; key: string }
interface ManagerCard {
  owner: string; token: string; cardId?: string; expires: number; offers: Map<string, Offer>;
  device?: string; page: number; revision: number;
  offline?: boolean; patchFailed?: boolean; expanded: Set<string>; patchTail?: Promise<boolean>;
  previous?: Map<string, Offer>;
  /** Last delivered selectors have a lifetime independent of one-shot management actions. */
  choices?: Map<string, Offer>;
  response?: { source: BindingLifetime; sourceElements(): any[]; nodes: number; bytes: number;
    patch?: (elements: any[], current?: () => boolean) => Promise<void> };
  activity?: ActivityLayout;
  activityTimer?: NodeJS.Timeout;
  activityPending?: boolean;
  activityDirty?: boolean;
  visible: string[];
}
interface Shortcut { cardId: string; source: BindingLifetime; owner: string; binding: BindingLifetime; threadId: string; expires: number; receipt?: Promise<string> }
interface Probe {
  owner: string; device: string; route: RegisteredConnection; promise: Promise<ThreadSummary[]>;
  resolve(value: ThreadSummary[]): void; reject(error: Error): void; timer: NodeJS.Timeout;
  request?: CatalogRequest; id: string; started: boolean; processing?: boolean;
}
const TTL = 3_600_000;
const markdown = (content: string) => ({ tag: 'markdown', content });
const button = (text: string, value: object, disabled = false) => ({ tag: 'button', text: { tag: 'plain_text', content: text },
  type: 'default', disabled, behaviors: [{ type: 'callback', value }] });
export const managerOpener = () => button('Manage threads', { action: 'thread_manager_open' });

/** Router-owned navigation. Tokens offer exact targets; catalogs and labels never grant authority. */
export class UnifiedThreadManager {
  private readonly cards = new Map<string, ManagerCard>();
  private readonly responses = new Map<string, ManagerCard>();
  private readonly latest = new Map<string, { token: string; order: number }>();
  private deliveryOrder = 0;
  private readonly activity = new Map<string, { binding: BindingLifetime; route: RegisteredConnection;
    active: ActiveThread[]; observedAt: number }>();
  private readonly shortcuts = new Map<string, Shortcut>();
  private readonly selecting = new Map<string, Promise<string>>();
  private readonly probes = new Map<string, Probe>();
  private readonly operations = new Set<Promise<unknown>>();
  private readonly notifiedOperations = new WeakSet<Promise<string>>();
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
      timer: setTimeout(() => this.finish(key, probe, undefined, 'Thread inventory timed out. Refresh to retry.'), 2000) };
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
      if (!this.current(p.owner, p.route)) { this.finish(key, p, undefined, 'Device connection changed.'); continue; }
      p.started = true; active++; owners.set(p.owner, (owners.get(p.owner) ?? 0) + 1);
      p.request = this.deps.catalog.begin(p.owner, p.device, p.route, () => this.current(p.owner, p.route));
      void this.deps.hub.sendToDevice(p.device, { type: 'status', messageId: p.id, timestamp: Date.now() })
        .then(sent => { if (!sent) this.finish(key, p, undefined, 'Device connection changed.'); }, () => this.finish(key, p, undefined, 'Status request failed.'));
    }
  }
  private finish(key: string, p: Probe, value?: ThreadSummary[], error = 'Thread inventory is unavailable.'): void {
    // A late notification or send failure can outlive the timeout and a retry on the same socket.
    if (this.probes.get(key) !== p) return;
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
    if (!isCompleteThreadCatalog(threads)) { this.finish(key, p); return true; }
    const binding = this.deps.store.getBindingLifetime(p.owner, device, 'card');
    // Optional persistence may fail; this correlated live response still verifies existence.
    if (p.request) await this.deps.catalog.accept(p.request, threads).catch(() => false);
    if (this.probes.get(key) !== p || !this.current(p.owner, p.route) || !binding || !this.live(binding)) return true;
    this.rememberInventory(binding, p.route, threads);
    await this.deps.selections.observeCatalog(p.owner, device, binding, threads,
      () => this.probes.get(key) === p && this.current(p.owner, p.route)).catch(() => {});
    this.finish(key, p, threads); return true;
  }
  /** Keep verified display data available even if the optional catalog could not be saved. */
  rememberInventory(binding: BindingLifetime, route: RegisteredConnection, threads: ThreadSummary[]): void {
    if (binding.deviceId !== route.deviceId || !this.live(binding) || !this.current(binding.openId, route)) return;
    const viewKey = JSON.stringify([binding.openId, binding.deviceId]);
    this.liveViews.delete(viewKey);
    this.liveViews.set(viewKey, { binding, route, threads: threads.map(({ id, name, status, backend, workspaceName }) =>
      ({ id, name, status, backend, workspaceName })), observedAt: Date.now() });
    const counts = new Map<string, number>(); let total = 0;
    for (const [id, view] of [...this.liveViews].reverse()) {
      const count = counts.get(view.binding.openId) ?? 0;
      if (!this.live(view.binding) || total >= 10000 || count >= 100) this.liveViews.delete(id);
      else { total++; counts.set(view.binding.openId, count + 1); }
    }
  }
  private view(owner: string, device: string): DeviceCatalogView {
    const route = this.deps.hub.getRegisteredConnection(device);
    const persisted = this.deps.catalog.view(owner, device, route);
    const live = this.liveViews.get(JSON.stringify([owner, device]));
    if (!live || !this.live(live.binding)) return persisted;
    const fresh = route && this.current(owner, live.route) && Date.now() - live.observedAt <= 30000;
    if (this.deps.catalog.available && (!fresh || !persisted.stale || (persisted.observedAt ?? 0) > live.observedAt)) return persisted;
    return { state: !route ? 'offline' : fresh ? 'complete' : 'unknown', stale: !fresh,
      threads: live.threads, observedAt: live.observedAt };
  }
  disconnect(device: string): void {
    this.clearActivity(device);
    for (const [key, p] of this.probes) if (p.device === device) this.finish(key, p, undefined, 'Device disconnected.');
  }
  clearActivity(device: string, owner = this.activity.get(device)?.binding.openId): void {
    this.activity.delete(device);
    const newest = owner && this.latest.get(owner);
    const card = newest && this.responses.get(newest.token);
    if (card && card.activity?.slots.some(slot => slot.binding.deviceId === device)) this.requestActivity(card);
  }
  /** Socket-scoped display data never reaches the authoritative inventory or selection paths. */
  receiveActivity(binding: BindingLifetime, socket: WebSocket, value: unknown): void {
    const { openId, deviceId } = binding;
    const route = this.deps.hub.getRegisteredConnection(deviceId);
    if (!route || route.socket !== socket || !this.live(binding) || !this.current(openId, route)) return;
    const active = parseThreadActivity(value);
    if (!active) return;
    const previous = this.observation(binding);
    if (previous && JSON.stringify(previous.active) === JSON.stringify(active)) return;
    this.activity.set(deviceId, { binding, route, active, observedAt: Date.now() });
    const newest = this.latest.get(openId);
    const card = newest && this.responses.get(newest.token);
    if (card?.activity?.slots.some(slot => sameLifetime(slot.binding, binding))) this.requestActivity(card);
  }
  private observation(binding: BindingLifetime) {
    const snapshot = this.activity.get(binding.deviceId);
    return snapshot && sameLifetime(snapshot.binding, binding) && this.live(binding)
      && this.current(binding.openId, snapshot.route) ? snapshot : undefined;
  }
  private latestCard(card: ManagerCard): boolean {
    try {
      return !!card.cardId && !!card.response?.patch
        && this.latest.get(card.owner)?.token === card.token && this.validCard(card);
    } catch {
      // The binding store can enter an uncertain state while the timer is pending.
      return false;
    }
  }
  /** Insert optional rows only after deciding which controls fit on the actual page. */
  private decorate(card: ManagerCard, layout: ActivityLayout): { elements: any[]; key: string } {
    const { nodes, bytes } = card.response ?? { nodes: 174, bytes: 2_800_000 };
    let elements = layout.elements;
    const rows: Array<[number, string]> = [];
    for (const { binding, index } of layout.slots) {
      const snapshot = this.observation(binding);
      const row = snapshot && threadActivityRow(snapshot.active, snapshot.observedAt);
      if (!row) continue;
      const next = [...elements];
      next.splice(index + rows.length, 0, row);
      if (!withinCardBudget(next, nodes, bytes)) continue;
      rows.push([index, row.content]);
      elements = next;
    }
    return { elements, key: JSON.stringify(rows) };
  }
  private withActivity(card: ManagerCard, elements: any[], slots: ActivitySlot[]): any[] {
    const layout = { elements, slots, key: '' };
    const decorated = this.decorate(card, layout);
    layout.key = decorated.key;
    card.activity = layout;
    return decorated.elements;
  }
  /** Coalesce changes on the selected reply without rotating buttons or writing selection history. */
  private requestActivity(card: ManagerCard, retry = false): void {
    if (!this.latestCard(card) || card.activityTimer) return;
    if (card.activityPending) { card.activityDirty = true; return; }
    card.activityTimer = setTimeout(() => {
      card.activityTimer = undefined;
      if (!this.latestCard(card)) return;
      card.activityPending = true;
      // Rebuild a revoked device group instead of blocking updates for the remaining devices.
      const rebuild = card.activity?.slots.some(slot => !this.live(slot.binding));
      const work = rebuild ? this.publish(card, card.revision, undefined, true)
        : (card.patchTail ?? Promise.resolve()).catch(() => {}).then(async () => {
          const layout = card.activity, revision = card.revision;
          if (!layout || !this.latestCard(card)) return false;
          const next = this.decorate(card, layout);
          if (next.key === layout.key) return true;
          const current = () => this.latestCard(card) && card.revision === revision && card.activity === layout
            && layout.slots.every(slot => this.live(slot.binding)) && this.decorate(card, layout).key === next.key;
          if (!current()) return false;
          // An ambiguous failure must force correction even if activity returns to the previous state.
          layout.key = '';
          await card.response!.patch!(next.elements, current);
          // Record what actually reached Feishu even if a newer frame arrived in flight.
          if (card.activity === layout) layout.key = next.key;
          return true;
        });
      card.patchTail = work;
      this.track(work.catch(() => false).then(ok => {
        card.activityPending = false;
        const dirty = card.activityDirty;
        card.activityDirty = false;
        if (dirty || (!ok && !retry)) this.requestActivity(card, !dirty);
      }));
    }, retry ? 3000 : 1000);
    card.activityTimer.unref?.();
  }
  private offer(card: ManagerCard, text: string, offer: Offer, disabled = false): any {
    // Preserve unchanged passive controls while a background inventory refresh is in flight.
    const prior = offer.op === 'select' ? undefined : card.previous && [...card.previous].find(([, old]) => old.revision === card.revision
      && !old.receipt && old.op === offer.op && old.threadId === offer.threadId && old.page === offer.page
      && (!old.binding && !offer.binding || sameLifetime(old.binding, offer.binding)));
    const id = offer.op === 'select' ? selectionId(card.token, offer.binding!, offer.threadId!) : prior?.[0] ?? randomUUID();
    card.offers.set(id, prior?.[1] ?? { ...offer, revision: card.revision });
    while (card.offers.size > 300) card.offers.delete(card.offers.keys().next().value!);
    return button(text, { action: 'thread_manager', token: card.token, op: id, rev: card.revision }, disabled);
  }
  async open(owner: string, device?: string): Promise<void> { await this.track(this.openCard(owner, device)); }
  private async openCard(owner: string, device?: string, recovery?: () => boolean): Promise<boolean> {
    if (this.stopped) return false;
    const card: ManagerCard = { owner, token: randomUUID(), expires: Date.now() + TTL, offers: new Map(), device, page: 0, revision: 0, expanded: new Set(), visible: [] };
    this.cards.set(card.token, card); this.trim(this.cards, 1000, 20);
    const elements = await this.render(card);
    if (!this.validCard(card) || recovery && !recovery()) { this.cards.delete(card.token); return false; }
    try {
      card.cardId = await this.deps.create(owner, elements) ?? undefined;
      if (!card.cardId) throw new Error('Could not open device controls. Retry /thread.');
    } catch (error) {
      this.cards.delete(card.token);
      throw error;
    }
    await this.remember(card);
    // A recovery follows a verified live inventory. Avoid a second probe on the click path.
    if (!recovery) this.refresh(card);
    else if (this.validCard(card) && !recovery()) {
      // Delivery raced a newer selection. Correct this late card without resending the switch.
      await this.publish(card, card.revision);
      return false;
    }
    return this.validCard(card);
  }
  private selectors(card: ManagerCard): Map<string, Offer> {
    return new Map([...card.offers].filter(([, offer]) => offer.op === 'select' && offer.revision === card.revision));
  }
  private async remember(card: ManagerCard, choices = this.selectors(card)): Promise<void> {
    card.choices = choices;
    if (!card.cardId || !this.deps.selectionCards) return;
    const expires = Math.min(card.expires - TTL + CARD_THREAD_TTL_MS,
      card.response ? this.deps.store.getCardThread(card.cardId)?.expiresAt ?? 0 : Infinity);
    try {
      await this.deps.selectionCards.remember(card.owner, card.cardId, card.token, expires,
        card.response?.source, choices.values(), () => this.validCard(card) && card.choices === choices);
    } catch {
      // An optional recovery write cannot undo delivery or turn it into a retry.
      console.error('Could not retain thread selection buttons. Live controls remain available.');
    }
  }
  private validCard(card: ManagerCard): boolean {
    const pool = card.response ? this.responses : this.cards;
    if (this.stopped || pool.get(card.token) !== card || card.expires <= Date.now()) return false;
    if (!card.response) return true;
    if (!this.live(card.response.source)) return false;
    if (!card.cardId) return true;
    return this.sourceCurrent(card.cardId, card.response.source);
  }
  private sourceCurrent(cardId: string, source: BindingLifetime): boolean {
    const origin = this.deps.store.getCardThread(cardId);
    return this.live(source) && !!origin && origin.openId === source.openId && origin.deviceId === source.deviceId
      && origin.epoch === source.epoch && origin.expiresAt > Date.now();
  }
  private findCard(token: string): ManagerCard | undefined { return this.cards.get(token) ?? this.responses.get(token); }
  private offered(card: ManagerCard, offer: Offer): boolean {
    return this.validCard(card) && offer.revision === card.revision && [...card.offers.values()].includes(offer);
  }
  /** Serialize network patches, checking presentation revision again after the previous patch settles. */
  private publish(card: ManagerCard, revision: number, prepared?: { elements: any[]; activity?: ActivityLayout }, latestOnly = false): Promise<boolean> {
    const current = () => this.validCard(card) && card.revision === revision && (!latestOnly || this.latestCard(card));
    const work = (card.patchTail ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (!current() || !card.cardId) return false;
      // Keep the visible offer table intact until Feishu accepts its replacement.
      const draft: ManagerCard = { ...card, offers: new Map(), previous: card.offers, visible: [] };
      const elements = prepared?.elements ?? await this.render(draft);
      if (!current()) return false;
      const choices = this.selectors(prepared ? card : draft);
      try {
        const result = card.response
          ? await card.response.patch!(elements, latestOnly ? current : undefined)
          : await this.deps.patch(card.cardId, elements);
        if (result === false) throw new Error('Card update was not confirmed. Reopen /thread.');
      } catch (error) {
        if (latestOnly) {
          if (current() && card.activity) card.activity.key = '';
          return false;
        }
        card.patchFailed = true;
        (card.response ? this.responses : this.cards).delete(card.token);
        throw error;
      }
      if (!this.validCard(card)) return false;
      if (!prepared && card.revision === revision) {
        card.offers = draft.offers; card.visible = draft.visible;
        card.page = draft.page; card.device = draft.device;
      }
      // A newer one-shot operation may already own the revision. Passive repaints
      // still need the controls actually delivered, without restoring old authority.
      if (card.response) {
        card.activity = prepared ? prepared.activity : draft.activity;
        if (card.activity && this.latestCard(card) && this.decorate(card, card.activity).key !== card.activity.key) {
          this.requestActivity(card);
        }
      }
      // This patch reached the screen even if a later one-shot action has advanced its revision.
      await this.remember(card, choices);
      return this.validCard(card) && card.revision === revision;
    });
    card.patchTail = work; return work;
  }
  /** Prepare only cached display state. Bind to the actual delivered card before accepting callbacks. */
  responseControls(owner: string, sourceDevice: string, sourceElements: () => any[], nodes = 160, bytes = 48000): { token: string; elements: any[] } | undefined {
    const source = this.deps.store.getBindingLifetime(owner, sourceDevice, 'card');
    if (!source || !withinCardBudget([...sourceElements(), managerOpener()], nodes, bytes)) return;
    const card: ManagerCard = { owner, token: randomUUID(), expires: Date.now() + TTL, offers: new Map(),
      page: 0, revision: 0, expanded: new Set(), visible: [], response: { source, sourceElements, nodes, bytes } };
    this.responses.set(card.token, card); this.trim(this.responses, 2500, 50);
    return { token: card.token, elements: this.renderResponse(card) };
  }
  /** Fence the previous page as soon as delivery succeeds, before asynchronous route and file binding. */
  noteResponseDelivery(token: string, order: number): void {
    const card = this.responses.get(token);
    if (!card?.response || !this.live(card.response.source)) return;
    const previous = this.latest.get(card.owner);
    if (previous && order <= previous.order) return;
    const old = previous && this.responses.get(previous.token);
    if (old?.activityTimer) clearTimeout(old.activityTimer);
    // Keep the chat order even when a failed or expired controller is removed.
    this.latest.delete(card.owner);
    this.latest.set(card.owner, { token, order });
    if (this.latest.size > 2500) this.latest.delete(this.latest.keys().next().value!);
  }
  async bindResponse(token: string, cardId: string, patch: (elements: any[], current?: () => boolean) => Promise<void>,
    budget?: { nodes: number; bytes: number }, order = ++this.deliveryOrder): Promise<void> {
    const card = this.responses.get(token); if (!card?.response) return;
    if (!card.cardId) this.retireResponse(cardId);
    card.cardId = cardId; card.response.patch = patch;
    if (budget) { card.response.nodes = Math.min(160, budget.nodes); card.response.bytes = Math.min(48000, budget.bytes); }
    if (!this.validCard(card)) { this.responses.delete(token); return; }
    this.noteResponseDelivery(token, order);
    await this.remember(card);
    if (this.latestCard(card)) {
      this.refresh(card, true);
      if (card.activity && this.decorate(card, card.activity).key !== card.activity.key) this.requestActivity(card);
    }
  }
  /** A queue decision replaces the entire assistant page with a receipt. */
  retireResponse(cardId: string): void {
    for (const [token, card] of this.responses) {
      if (card.cardId !== cardId) continue;
      if (card.activityTimer) clearTimeout(card.activityTimer);
      this.responses.delete(token);
    }
  }
  hasResponse(cardId: string): boolean { return [...this.responses.values()].some(c => c.cardId === cardId && this.validCard(c)); }
  refreshResponse(cardId: string): Promise<boolean> {
    const card = [...this.responses.values()].find(c => c.cardId === cardId);
    return card ? this.publish(card, ++card.revision) : Promise.resolve(false);
  }
  private online(owner: string, device: string): boolean {
    const route = this.deps.hub.getRegisteredConnection(device); return !!route && this.current(owner, route);
  }
  private layout(card: ManagerCard) {
    const devices = this.deps.store.getUserBinding(card.owner)?.devices.map(d => d.deviceId) ?? [];
    const focus = card.response?.source.deviceId ?? this.deps.store.getUserBinding(card.owner)?.activeDeviceId ?? undefined;
    return adaptiveDeviceLayout(devices, id => this.online(card.owner, id), focus, card.expanded, card.page, card.offline);
  }
  private group(card: ManagerCard, device: string, expanded: boolean): any[] {
    const binding = this.deps.store.getBindingLifetime(card.owner, device, 'card'); if (!binding) return [];
    const view = this.view(card.owner, device), online = this.online(card.owner, device);
    const state = !online ? 'offline' : view.state === 'complete' && !view.stale ? 'online' : `online · ${view.state}`;
    const elements = [markdown(`**${this.deps.display.label(card.owner, device)}** · ${state}${view.stale ? ' · stale/unknown' : ''}`)];
    if (!expanded) return [...elements, ...buttonRows([this.offer(card, online ? 'Expand' : card.response ? 'View threads' : 'Threads & device', { op: online ? 'expand' : 'detail', binding })])];
    const active = this.deps.store.getUserBinding(card.owner)?.activeDeviceId;
    const selected = this.deps.bindings.getThreadSelection(card.owner, device);
    const inventory = view.threads ?? [];
    const buttons = threadsForQuickSwitch(inventory).map(thread => {
      const chosen = active === device && (selected.status === 'valid' ? selected.threadId === thread.id : selected.status === 'none' && thread.name === 'default');
      return { ...this.offer(card, threadButtonLabel(thread, chosen), { op: 'select', binding, threadId: thread.id }, !online), type: chosen ? 'primary' : 'default' };
    });
    const next = newThreadPresentation(inventory.length, !online, view.stale);
    elements.push(...buttonRows([...buttons, this.offer(card, next.label, { op: 'new', binding }, next.disabled)]));
    const overflow = inventory.length > buttons.length;
    if (!card.response) elements.push(this.offer(card, 'Refresh threads', { op: 'refresh', binding }));
    if (!card.response || inventory.length > THREADS_PER_PAGE) {
      elements.push(this.offer(card, overflow ? 'More threads' : 'Threads & device', { op: 'detail', binding }));
    }
    if (card.expanded.has(device)) elements.push(this.offer(card, 'Collapse', { op: 'collapse', binding }));
    return packButtonRuns(elements);
  }
  private renderResponse(card: ManagerCard): any[] {
    card.offers.clear(); card.visible = [];
    const response = card.response!, layout = this.layout(card); card.page = layout.page;
    const source = response.sourceElements(), navigation = [managerOpener()];
    if (!this.online(card.owner, response.source.deviceId)) {
      const disable = (value: any) => {
        if (!value || typeof value !== 'object') return;
        if (value.tag === 'button') value.disabled = true;
        Object.values(value).forEach(disable);
      };
      disable(source);
    }
    if (card.offline) navigation.unshift(this.offer(card, 'Online devices', { op: 'overview', page: 0 }));
    else if (layout.offlineCount) navigation.unshift(this.offer(card, `Offline devices (${layout.offlineCount})`, { op: 'offline', page: 0 }));
    if (layout.pages > 1) this.pages(card, navigation, layout.pages);
    let tail = packButtonRuns(navigation);
    if (!withinCardBudget([...source, ...tail], response.nodes, response.bytes)) {
      // Optional navigation cannot displace the original source or required manager entry.
      card.offers.clear();
      tail = buttonRows([managerOpener()]);
      if (!withinCardBudget([...source, ...tail], response.nodes, response.bytes)) tail = [managerOpener()];
    }
    if (!withinCardBudget([...source, ...tail], response.nodes, response.bytes)) {
      throw new Error('Thread controls exceed the available card space. Reopen /thread.');
    }
    const navigationOffers = new Set(card.offers.keys());
    const elements = [...source];
    const first = source.findIndex(element => element.tag === 'column_set');
    const slots: ActivitySlot[] = first < 0 ? [] : [{ binding: response.source, index: first }];
    for (const item of layout.devices) {
      if (item.deviceId === response.source.deviceId) continue;
      const previousOffers = new Set(card.offers.keys());
      const group = this.group(card, item.deviceId, item.expanded);
      const binding = this.deps.store.getBindingLifetime(card.owner, item.deviceId, 'card');
      if (withinCardBudget([...elements, ...group, ...tail], response.nodes, response.bytes)) {
        if (item.expanded && binding && group.length) slots.push({ binding, index: elements.length + 1 });
        elements.push(...group); if (item.expanded) card.visible.push(item.deviceId);
      } else {
        if (card.expanded.has(item.deviceId)) {
          // Switch this card to the explicitly expanded device when both full
          // groups cannot fit together. Collapse restores the source buttons.
          const priorOffers = new Map(card.offers);
          for (const id of card.offers.keys()) if (!navigationOffers.has(id)) card.offers.delete(id);
          const expanded = this.group(card, item.deviceId, true);
          const firstRow = source.findIndex(element => element.tag === 'column_set');
          const heading = firstRow < 0 ? [] : source.slice(0, firstRow);
          if (withinCardBudget([...heading, ...expanded, ...tail], response.nodes, response.bytes)) {
            card.visible = [item.deviceId];
            return this.withActivity(card, [...heading, ...expanded, ...tail],
              binding && expanded.length ? [{ binding, index: heading.length + 1 }] : []);
          }
          card.offers.clear();
          for (const [id, offer] of priorOffers) card.offers.set(id, offer);
        }
        for (const id of card.offers.keys()) if (!previousOffers.has(id)) card.offers.delete(id);
        const compact = this.group(card, item.deviceId, false);
        if (withinCardBudget([...elements, ...compact, ...tail], response.nodes, response.bytes)) elements.push(...compact);
        else {
          for (const id of card.offers.keys()) if (!previousOffers.has(id)) card.offers.delete(id);
          const notice = markdown('More device threads are available in Manage threads.');
          if (withinCardBudget([...elements, notice, ...tail], response.nodes, response.bytes)) elements.push(notice);
          break;
        }
      }
    }
    return this.withActivity(card, [...elements, ...tail], slots);
  }
  private async render(card: ManagerCard): Promise<any[]> {
    if (card.response) return this.renderResponse(card);
    card.offers.clear(); card.visible = [];
    const user = this.deps.store.getUserBinding(card.owner);
    const devices = user?.devices ?? [];
    const active = devices.find(device => device.deviceId === user?.activeDeviceId);
    const selected = active ? this.deps.bindings.getThreadSelection(card.owner, active.deviceId) : undefined;
    const selectedName = active && selected?.status === 'valid'
      ? this.view(card.owner, active.deviceId).threads?.find(thread => thread.id === selected.threadId)?.name ?? selected.threadId : undefined;
    const target = active ? `${this.deps.display.label(card.owner, active.deviceId)} / ${escapeDeviceLabel(selectedName ?? (selected?.status === 'invalid' ? 'Invalid selection' : 'default'))}` : 'No device selected';
    const elements = [markdown(`Send next to: ${target}`)];
    if (card.device) {
      const binding = this.deps.store.getBindingLifetime(card.owner, card.device, 'card');
      if (!binding) { card.device = undefined; return this.render(card); }
      const route = this.online(card.owner, card.device);
      card.visible = route ? [card.device] : [];
      const view = this.view(card.owner, card.device);
      const snapshot = this.observation(binding);
      elements.push(markdown(`**${this.deps.display.label(card.owner, card.device)}**\nSelector: ${escapeDeviceLabel(this.deps.display.get(card.owner, card.device)?.suffix ?? card.device)}\n${view.state === 'offline' ? 'offline' : `online · ${view.state}`}${view.stale ? ' · cached inventory is stale' : ''}${view.observedAt ? `\nInventory received: ${new Date(view.observedAt).toISOString()}` : '\nInventory not yet known.'}`));
      const next = newThreadPresentation(view.threads?.length ?? 0, !route, view.stale);
      elements.push(this.offer(card, 'All devices', { op: 'overview', page: 0 }), this.offer(card, 'Refresh', { op: 'refresh', binding }),
        this.offer(card, next.label, { op: 'new', binding }, next.disabled),
        this.offer(card, 'Edit alias', { op: 'alias', binding }), this.offer(card, 'Clear alias', { op: 'alias-clear', binding }));
      const threads = orderThreadsForDisplay(view.threads ?? []), pages = Math.max(1, Math.ceil(threads.length / THREADS_PER_PAGE));
      card.page = Math.min(card.page, pages - 1);
      for (const thread of threads.slice(card.page * THREADS_PER_PAGE, (card.page + 1) * THREADS_PER_PAGE)) {
        const chosen = active?.deviceId === card.device && (selected?.status === 'valid' ? selected.threadId === thread.id : selected?.status === 'none' && thread.name === 'default');
        const status = snapshot ? snapshot.active.find(item => item.id === thread.id)?.status ?? 'idle' : thread.status;
        elements.push(markdown(`${escapeDeviceLabel(threadButtonLabel(thread, chosen))} · ${status}`),
          this.offer(card, 'Select', { op: 'select', binding, threadId: thread.id }, !route),
          this.offer(card, 'Manage', { op: 'manage', binding, threadId: thread.id }, !route));
      }
      this.pages(card, elements, pages, binding);
    } else {
      const layout = this.layout(card); card.page = layout.page;
      if (!devices.length) elements.push(markdown('No bound devices. Use /bind with a CLI binding code.'));
      else if (!layout.onlineCount && !card.offline) elements.push(markdown('No online devices. Offline devices remain available below.'));
      // Reserve every device entry and navigation before expanding whole groups.
      // Five explicitly expanded devices can exceed the node limit after adding columns.
      const groups = layout.devices.map(item => {
        const before = new Set(card.offers.keys());
        const elements = this.group(card, item.deviceId, false);
        return { elements, offers: [...card.offers.keys()].filter(id => !before.has(id)) };
      });
      const navigation: any[] = [];
      if (card.offline) navigation.push(this.offer(card, 'Online devices', { op: 'overview', page: 0 }));
      else if (layout.offlineCount) navigation.push(this.offer(card, `Offline devices (${layout.offlineCount})`, { op: 'offline', page: 0 }));
      navigation.push(this.offer(card, 'Refresh', { op: 'refresh' })); this.pages(card, navigation, layout.pages);
      const tail = packButtonRuns(navigation);
      for (const [index, item] of layout.devices.entries()) {
        if (!item.expanded) continue;
        const before = new Set(card.offers.keys());
        const expanded = this.group(card, item.deviceId, true);
        const candidate = groups.flatMap((group, i) => i === index ? expanded : group.elements);
        // Leave headroom for the card title/body wrappers and delivery decoration.
        if (withinCardBudget([...elements, ...candidate, ...tail], 174, 2_800_000)) {
          for (const id of groups[index].offers) card.offers.delete(id);
          groups[index].elements = expanded; card.visible.push(item.deviceId);
        } else {
          for (const id of card.offers.keys()) if (!before.has(id)) card.offers.delete(id);
        }
      }
      const slots: ActivitySlot[] = [];
      for (const [index, group] of groups.entries()) {
        const id = layout.devices[index].deviceId;
        const binding = this.deps.store.getBindingLifetime(card.owner, id, 'card');
        if (binding && card.visible.includes(id) && group.elements.length) slots.push({ binding, index: elements.length + 1 });
        elements.push(...group.elements);
      }
      return this.decorate(card, { elements: [...elements, ...tail], slots, key: '' }).elements;
    }
    return packButtonRuns(elements);
  }
  private pages(card: ManagerCard, elements: any[], pages: number, binding?: BindingLifetime): void {
    if (pages <= 1) return;
    elements.push(markdown(`Page ${card.page + 1} / ${pages}`));
    if (card.page > 0) elements.push(this.offer(card, 'Previous', { op: binding ? 'detail' : card.offline ? 'offline' : 'overview', binding, page: card.page - 1 }));
    if (card.page + 1 < pages) elements.push(this.offer(card, 'Next', { op: binding ? 'detail' : card.offline ? 'offline' : 'overview', binding, page: card.page + 1 }));
  }
  private refresh(card: ManagerCard, latestOnly = false): void {
    const revision = card.revision;
    this.track((async () => {
      let changed = false;
      const devices = [...card.visible];
      if (card.device && !devices.includes(card.device)) devices.push(card.device);
      // Repair missed allocations off the render/ack path; uncertain stores stay fenced.
      if (this.deps.display.available) for (const device of devices) {
        if (!this.validCard(card)) return;
        if (!this.deps.display.get(card.owner, device)) { await this.deps.display.allocateBinding(card.owner, device); changed = true; }
      }
      const probes = devices.filter(id => this.deps.hub.getRegisteredConnection(id));
      await Promise.allSettled(probes.map(id => this.inventory(card.owner, id)));
      if (card.response && !changed && !probes.length) return;
      if (this.validCard(card) && card.revision === revision && card.cardId) {
        await this.publish(card, revision, undefined, latestOnly);
      }
    })()).catch(() => {
      if (!this.stopped && card.expires > Date.now() && (!card.response || this.live(card.response.source))) this.track(this.deps.notify(card.owner, 'Device controls could not be refreshed. Retry /thread.')).catch(() => {});
    });
  }
  /** Acknowledgement never waits indefinitely for probes, storage or Feishu. */
  async acknowledge(owner: string, operation: Promise<string>, current = () => !this.stopped): Promise<string> {
    const work = this.track(operation);
    let timer: NodeJS.Timeout | undefined;
    let outcome: string | undefined;
    try { outcome = await Promise.race([work, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 1100); })]); }
    finally { if (timer) clearTimeout(timer); }
    if (outcome !== undefined) return outcome;
    if (!this.notifiedOperations.has(work)) {
      this.notifiedOperations.add(work);
      this.track(work.then(async text => { if (current()) await this.deps.notify(owner, text); }, async error => {
        if (current()) await this.deps.notify(owner, error instanceof Error ? error.message : 'Thread operation failed. Reopen /thread.');
      })).catch(() => {});
    }
    return 'Verification is pending. The confirmed outcome will follow; do not repeat the action.';
  }
  async select(binding: BindingLifetime, threadId: string, originCurrent = () => true, switchEventHash?: string, arrival?: number): Promise<string> {
    if (!this.live(binding) || !originCurrent()) throw new Error('This target expired. Reopen /thread.');
    const route = this.deps.hub.getRegisteredConnection(binding.deviceId);
    if (!route || !this.current(binding.openId, route)) throw new Error('The original device is offline.');
    const fence = this.deps.selections.beginSwitch(binding.openId, binding.deviceId, arrival);
    if (switchEventHash) fence.switchEventHash = switchEventHash;
    try {
      const threads = await this.inventory(binding.openId, binding.deviceId), target = threads.find(t => t.id === threadId);
      if (!target) throw new Error('This thread no longer exists. Refresh the original device.');
      const current = () => this.live(binding) && originCurrent() && this.current(binding.openId, route);
      const result = await this.deps.selections.select(binding.openId, binding.deviceId, target.id, target.name, fence, current);
      if (result !== 'selected') throw new Error('A newer selection or connection superseded this request.');
      const lifetime = this.deps.store.getBindingLifetime(binding.openId, binding.deviceId, 'schedule');
      if (lifetime) this.track(this.deps.display.recordRecent(lifetime, target.id)).catch(() => {});
      return `Saved target: ${this.deps.display.label(binding.openId, binding.deviceId, 'plain')} / ${target.name} at ${new Date().toISOString()}.`;
    } catch (error) {
      if (switchEventHash && !this.deps.selections.isCurrent(fence)) {
        await this.deps.store.consumeThreadDelivery(switchEventHash);
      }
      throw error;
    } finally { this.deps.selections.finishSwitch(fence); }
  }
  /** A saved preference survives a missing reply body. Open controls without replacing the old answer. */
  async recoverSelection(owner: string, saved: string, current: () => boolean): Promise<string> {
    const warning = `${saved} The original card could not be refreshed.`;
    if (!this.stopped && current()) {
      try {
        const opened = await this.track(this.openCard(owner, undefined, current));
        if (opened && !this.stopped && current()) return `${warning} Opened a fresh thread list.`;
      } catch { /* The selection has already committed. Never replay it to repair the display. */ }
    }
    return `${warning} Check /thread before sending another message.`;
  }
  private choice(owner: string, cardId: string, payload: any): { binding: BindingLifetime; threadId: string; card?: ManagerCard } | undefined {
    if (this.stopped || !cardId || typeof cardId !== 'string') return;
    const card = this.findCard(payload?.token);
    if (card && this.validCard(card)) {
      const offer = card.choices?.get(payload?.op);
      if (card.owner !== owner || card.cardId !== cardId || offer?.op !== 'select' || !offer.binding
        || !offer.threadId || !this.live(offer.binding)) return;
      return { binding: offer.binding, threadId: offer.threadId, card };
    }
    return this.deps.selectionCards?.resolve(owner, cardId, payload?.token, payload?.op);
  }
  private choose(owner: string, cardId: string, payload: any, target: { binding: BindingLifetime; threadId: string; card?: ManagerCard },
    eventHash?: string): Promise<string> {
    const { binding, threadId, card } = target;
    const key = JSON.stringify([owner, cardId, payload.token, payload.op, eventHash]);
    const pending = this.selecting.get(key);
    if (pending) return pending;
    if (eventHash && this.deps.store.hasThreadSwitchReceipt(eventHash)) {
      return Promise.resolve('Switch request already received. Check /thread for the current selection.');
    }
    const current = () => {
      const latest = this.choice(owner, cardId, payload);
      return latest?.threadId === threadId && sameLifetime(latest.binding, binding);
    };
    // A failed probe must leave all visible controls usable, including the one just clicked.
    const work = this.deps.selections.withDelivery(owner, eventHash, arrival =>
      this.select(binding, threadId, current, eventHash, arrival)).then(async saved => {
      if (card && current()) {
        try { if (await this.publish(card, card.revision)) return saved; }
        catch { /* Fall through to fresh controls without repeating the switch. */ }
      }
      return this.recoverSelection(owner, saved, () => {
        const selected = this.deps.bindings.getThreadSelection(owner, binding.deviceId);
        return this.live(binding) && this.deps.store.getUserBinding(owner)?.activeDeviceId === binding.deviceId
          && selected.status === 'valid' && selected.threadId === threadId
          && (card ? !card.response || this.sourceCurrent(cardId, card.response.source) : current());
      });
    }).finally(() => this.selecting.delete(key));
    this.selecting.set(key, work);
    return this.track(work);
  }
  async newThread(binding: BindingLifetime, originCurrent = () => true, arrival?: number): Promise<string> {
    if (!this.live(binding) || !originCurrent()) throw new Error('This target expired. Reopen /thread.');
    const route = this.deps.hub.getRegisteredConnection(binding.deviceId);
    if (!route || !this.current(binding.openId, route)) throw new Error('The original device is offline.');
    const intent = this.deps.selections.beginIntent(binding.openId, binding.deviceId, arrival);
    if (!this.deps.selections.isCurrent(intent)) throw new Error('New thread selection was superseded.');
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
        && item.cardId === cardId && this.sourceCurrent(cardId, item.source)
        && item.expires > Date.now() && this.live(item.binding) && this.live(item.source);
    }
    const card = this.findCard(payload?.token), offer = card?.offers.get(payload?.op);
    if (!card || !this.validCard(card) || card.choices?.has(payload?.op)) return () => !!this.choice(owner, cardId, payload);
    return () => !!card && !!offer && typeof cardId === 'string' && !!cardId && !this.stopped && card.owner === owner && card.cardId === cardId
      && card.expires > Date.now() && (this.validCard(card) || card.patchFailed === true)
      && (offer.revision === card.revision || offer.outcomeRevision === card.revision)
      && (!card.response || this.sourceCurrent(cardId, card.response.source))
      && (!offer.binding || this.live(offer.binding));
  }
  action(owner: string, cardId: string, payload: any, form?: any, eventHash?: string): Promise<string> {
    try {
      this.trim(this.cards, 1000, 20);
      const target = this.choice(owner, cardId, payload);
      if (target) return this.choose(owner, cardId, payload, target, eventHash);
      const card = this.findCard(payload?.token), offer = card?.offers.get(payload?.op);
      if (!card || typeof cardId !== 'string' || !cardId || !card.cardId || card.owner !== owner || card.cardId !== cardId || !offer || !this.offered(card, offer)
        || offer.op === 'select' || offer.binding && !this.live(offer.binding)) throw new Error('This control expired. Reopen /thread.');
      const mutation = ['new', 'alias-save', 'alias-clear', 'confirm-clear', 'confirm-delete', 'abort'].includes(offer.op);
      if (mutation && offer.receipt) return offer.receipt;
      // Invalid input has not admitted a write and must not consume the form's receipt.
      if (offer.op === 'alias-save') validateDeviceLabel(form?.device_alias);
      if (mutation) offer.revision = ++card.revision;
      const operation = this.perform(card, offer, form);
      if (mutation) offer.receipt = operation;
      return this.track(operation);
    } catch (error) { return Promise.reject(error); }
  }
  private async perform(card: ManagerCard, offer: Offer, form: any): Promise<string> {
    const binding = offer.binding, current = () => this.offered(card, offer) && (!binding || this.live(binding));
    let revision = card.revision;
    const patch = (elements: any[], activity?: ActivityLayout) => this.publish(card, revision, { elements, activity });
    const nextView = () => { if (card.revision !== revision) return false; revision = ++card.revision; offer.outcomeRevision = revision; return true; };
    const publishCommitted = async (result: string, dispatched = false): Promise<string> => {
      if (nextView()) {
        try { await this.publish(card, revision); }
        catch { throw new Error(`${result} ${dispatched ? 'The command was already sent.' : 'The change was already saved.'} The card update could not be confirmed. Do not repeat the action; reopen /thread to verify.`); }
      }
      return result;
    };
    if (offer.op === 'new') {
      const result = await this.newThread(binding!, current);
      return publishCommitted(result, true);
    }
    if (offer.op === 'alias-save' || offer.op === 'alias-clear') {
      const life = this.deps.store.getBindingLifetime(card.owner, binding!.deviceId, 'schedule');
      if (!life || !current()) throw new Error('Binding changed. Reopen /thread.');
      const alias = offer.op === 'alias-clear' ? null : form?.device_alias;
      if (!await this.deps.display.setAlias(life, alias, current)) throw new Error('Alias was not saved. Reopen /thread.');
      return publishCommitted(offer.op === 'alias-clear' ? 'Device alias cleared.' : 'Device alias saved.');
    }
    if (offer.op === 'alias') {
      if (!nextView()) return 'A newer manager view is open.';
      await patch(packButtonRuns([markdown(`Alias for **${this.deps.display.label(card.owner, binding!.deviceId)}** (1–48 plain characters)`),
        { tag: 'form', name: 'alias_form', elements: [{ tag: 'input', name: 'device_alias', placeholder: { tag: 'plain_text', content: 'Device alias' }, required: true },
          { ...this.offer(card, 'Save alias', { op: 'alias-save', binding }), name: 'save', form_action_type: 'submit' }] },
        this.offer(card, 'Cancel', { op: 'detail', binding, page: card.page })]));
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
        await patch(packButtonRuns([markdown(`**${this.deps.display.label(card.owner, binding!.deviceId)} / ${escapeDeviceLabel(thread.name)}**`),
          ...actions.map(op => this.offer(card, op === 'menu' ? 'Command menu' : op, { op, binding, threadId: thread.id })), this.offer(card, 'Back to threads', { op: 'detail', binding }), managerOpener()]));
        return 'Thread management opened.';
      }
      if (offer.op === 'clear' || offer.op === 'delete') {
        if (!nextView()) return 'A newer manager view is open.';
        await patch(packButtonRuns([markdown(`Confirm ${offer.op}: **${this.deps.display.label(card.owner, binding!.deviceId)} / ${escapeDeviceLabel(thread.name)}**\n${offer.op === 'clear' ? 'Starts a fresh conversation and clears thread schedules under the CLI safety checks.' : 'Deletes this exact thread only if the CLI ownership, activity and history checks permit it.'}`),
          this.offer(card, `Confirm ${offer.op}`, { op: offer.op === 'clear' ? 'confirm-clear' : 'confirm-delete', binding, threadId: thread.id }), this.offer(card, 'Back to threads', { op: 'detail', binding }), managerOpener()]));
        return 'Review the target-specific confirmation.';
      }
      if (offer.op === 'menu') { await this.deps.menu(card.owner, binding!.deviceId, thread); return 'Command menu opened.'; }
      if (offer.op === 'confirm-delete' && !this.deps.canDelete(binding!.deviceId)) throw new Error('This CLI requires the explicit /thread delete command.');
      const command = offer.op === 'abort' ? '/abort' : offer.op === 'confirm-clear' ? '/clear' : `/thread delete ${thread.name}`;
      await this.deps.command(card.owner, binding!.deviceId, command, thread, undefined, live, offer.op === 'confirm-delete');
      const result = await publishCommitted(`${offer.op === 'abort' ? 'Abort' : offer.op === 'confirm-clear' ? 'Clear' : 'Delete'} sent to ${this.deps.display.label(card.owner, binding!.deviceId, 'plain')} / ${thread.name}.`, true);
      this.refresh(card); return result;
    }
    if (offer.op === 'detail' && card.response) {
      await this.open(card.owner, binding!.deviceId);
      return 'Device details opened.';
    }
    if (!nextView()) return 'A newer manager view is open.';
    if (offer.op === 'overview' || offer.op === 'offline') { card.device = undefined; card.offline = offer.op === 'offline'; card.page = offer.page ?? 0; }
    if (offer.op === 'expand') card.expanded.add(binding!.deviceId);
    if (offer.op === 'collapse') card.expanded.delete(binding!.deviceId);
    if (offer.op === 'detail') {
      card.device = binding!.deviceId; card.page = offer.page ?? 0;
    }
    if (card.response) {
      // Navigation exposes its offers immediately, but the activity renderer must
      // retain the previous delivered controls until this patch is confirmed.
      const view: ManagerCard = { ...card, offers: new Map() };
      const elements = this.renderResponse(view);
      card.offers = view.offers; card.visible = view.visible; card.page = view.page;
      await patch(elements, view.activity);
    } else await patch(await this.render(card));
    if (offer.op === 'expand' && !card.visible.includes(binding!.deviceId)) {
      await this.open(card.owner, binding!.deviceId); return 'Thread details opened; this view has limited space.';
    }
    this.refresh(card); return 'Thread manager refreshed.';
  }
  recent(owner: string, sourceDevice: string, cardId?: string): any[] {
    const origin = cardId && this.deps.store.getCardThread(cardId);
    const source = this.deps.store.getBindingLifetime(owner, sourceDevice, 'card');
    if (!origin || !source || !this.sourceCurrent(cardId!, source)) return [];
    this.trim(this.shortcuts, 2500, 50);
    return this.deps.display.recent(owner).filter(r => r.deviceId !== sourceDevice).slice(0, 2).flatMap(r => {
      const binding = this.deps.store.getBindingLifetime(owner, r.deviceId, 'card'); if (!binding) return [];
      const token = randomUUID(); this.shortcuts.set(token, { cardId: cardId!, source, owner, binding, threadId: r.threadId, expires: Date.now() + TTL });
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
  shortcut(owner: string, token: string, cardId?: string): Promise<string> {
    this.trim(this.shortcuts, 2500, 50);
    const item = this.shortcuts.get(token);
    if (!item || item.owner !== owner || item.cardId !== cardId || !this.live(item.binding) || !this.live(item.source)
      || !this.sourceCurrent(cardId!, item.source)) return Promise.reject(new Error('This shortcut expired. Reopen /thread.'));
    return item.receipt ??= this.track(this.select(item.binding, item.threadId, this.callbackCurrent(owner, cardId!, { action: 'thread_remote', token })));
  }
  async stop(): Promise<void> {
    this.stopped = true;
    for (const card of this.responses.values()) if (card.activityTimer) clearTimeout(card.activityTimer);
    this.latest.clear(); this.activity.clear();
    for (const [key, p] of this.probes) this.finish(key, p, undefined, 'Router stopped. Reopen /thread after reconnecting.');
    this.cards.clear(); this.responses.clear(); this.shortcuts.clear(); this.liveViews.clear();
    while (this.operations.size) await Promise.allSettled([...this.operations]);
  }
}

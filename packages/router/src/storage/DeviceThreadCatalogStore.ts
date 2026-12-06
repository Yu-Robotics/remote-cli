import { randomUUID } from 'crypto';
import type { ThreadSummary } from '../types';
import { isCompleteThreadCatalog } from '../binding/ThreadSelectionManager';
import { DeviceMetadataFile } from './DeviceMetadataFile';
import { metadataKey, record, sameLifetime, validLifetime, type BindingLifetime, type DeviceMetadataAuthority } from './DeviceMetadata';

export interface CatalogConnection { instance: string; generation: number }
interface CatalogEntry extends BindingLifetime {
  observedAt: number;
  complete: true;
  threads: ThreadSummary[];
  connection: CatalogConnection;
}
interface CatalogData { version: 1; devices: Record<string, CatalogEntry> }
export interface CatalogRequest extends BindingLifetime {
  id: string;
  connection: CatalogConnection;
  expiresAt: number;
}
export interface DeviceCatalogView {
  state: 'unknown' | 'loading' | 'complete' | 'unavailable' | 'offline';
  stale: boolean;
  observedAt?: number;
  threads?: ThreadSummary[];
}
const validConnection = (value: unknown): value is CatalogConnection => record(value)
  && typeof value.instance === 'string' && value.instance.length > 0 && value.instance.length <= 200
  && Number.isSafeInteger(value.generation) && value.generation > 0;
function validSummaries(value: unknown): value is ThreadSummary[] {
  return isCompleteThreadCatalog(value) && value.every(item =>
    (item.backend === undefined || ['claude', 'agy', 'codex', 'opencode', 'kimi', 'zcode', 'pi', 'dsh'].includes(item.backend))
    && (item.workspaceName === undefined || typeof item.workspaceName === 'string' && item.workspaceName.length <= 1000));
}
function valid(value: unknown): value is CatalogData {
  return record(value) && value.version === 1 && record(value.devices) && Object.entries(value.devices).every(([key, item]) =>
    validLifetime(item) && metadataKey(item.openId, item.deviceId) === key && item.complete === true
    && Number.isSafeInteger(item.observedAt) && item.observedAt >= 0 && validConnection(item.connection) && validSummaries(item.threads));
}
const sameConnection = (a: CatalogConnection, b: CatalogConnection) => a.instance === b.instance && a.generation === b.generation;
const connectionIdentity = (value: CatalogConnection): CatalogConnection => ({ instance: value.instance, generation: value.generation });

/** Bounded display inventory. It cannot authorize execution or prove absence from a stale snapshot. */
export class DeviceThreadCatalogStore {
  private readonly file: DeviceMetadataFile<CatalogData>;
  private readonly pending = new Map<string, { request: CatalogRequest; current: () => boolean }>();
  private readonly observations = new Map<string, { request: CatalogRequest; state: 'complete' | 'unavailable' }>();
  private readonly lru = new Map<string, number>();
  private clock = 0;
  private readonly perUser: number;
  private readonly global: number;
  constructor(filename: string, private readonly authority: DeviceMetadataAuthority,
    private readonly options: { perUser?: number; global?: number; now?: () => number; freshMs?: number } = {}) {
    this.perUser = Math.max(1, Math.min(100, options.perUser ?? 100));
    this.global = Math.max(1, Math.min(10_000, options.global ?? 10_000));
    this.file = new DeviceMetadataFile(filename, () => ({ version: 1, devices: {} }), valid);
  }
  private now(): number { return this.options.now?.() ?? Date.now(); }
  get available(): boolean { return this.file.available; }
  stop(): Promise<void> { return this.file.stop(); }
  private touch(key: string): void { this.lru.set(key, this.clock = Math.max(this.clock + 1, this.now())); }
  private live(item: BindingLifetime): boolean {
    return sameLifetime(item, this.authority.lifetime(item.openId, item.deviceId, 'card'));
  }
  async initialize(): Promise<boolean> {
    this.pending.clear(); this.observations.clear(); this.lru.clear();
    if (!await this.file.initialize()) return false;
    try { await this.prune(); return true; } catch { return false; }
  }
  private bound(data: CatalogData): void {
    for (const [key, item] of Object.entries(data.devices)) if (!this.live(item)) delete data.devices[key];
    const ordered = Object.entries(data.devices).sort((a, b) => (this.lru.get(b[0]) ?? b[1].observedAt) - (this.lru.get(a[0]) ?? a[1].observedAt));
    const counts = new Map<string, number>();
    let total = 0;
    for (const [key, item] of ordered) {
      const count = counts.get(item.openId) ?? 0;
      if (total >= this.global || count >= this.perUser) delete data.devices[key];
      else { total++; counts.set(item.openId, count + 1); }
    }
    for (const key of this.lru.keys()) if (!data.devices[key]) this.lru.delete(key);
    for (const [key, item] of this.observations) if (!this.live(item.request) || item.state === 'complete' && !data.devices[key]) this.observations.delete(key);
  }
  async prune(): Promise<boolean> { return this.file.mutate(data => { this.bound(data); }); }
  private expire(): void {
    for (const [key, item] of this.pending) {
      if (item.request.expiresAt <= this.now() || !this.live(item.request) || !item.current()) {
        this.pending.delete(key);
        this.observe(item.request, 'unavailable');
      }
    }
  }
  private observe(request: CatalogRequest, state: 'complete' | 'unavailable'): void {
    const key = metadataKey(request.openId, request.deviceId);
    this.observations.delete(key);
    if (this.live(request)) this.observations.set(key, { request: structuredClone(request), state });
    const counts = new Map<string, number>();
    let total = 0;
    for (const [entryKey, item] of [...this.observations].reverse()) {
      const count = counts.get(item.request.openId) ?? 0;
      if (!this.live(item.request) || total >= this.global || count >= this.perUser) this.observations.delete(entryKey);
      else { total++; counts.set(item.request.openId, count + 1); }
    }
  }
  /** Correlate with a captured registered bound socket; current must recheck socket, generation and owner. */
  begin(openId: string, deviceId: string, connection: CatalogConnection, current: () => boolean): CatalogRequest | undefined {
    this.expire();
    const binding = this.authority.lifetime(openId, deviceId, 'card');
    if (!binding || !validConnection(connection) || !current()) return;
    const key = metadataKey(openId, deviceId), previous = this.pending.get(key);
    if (previous && sameLifetime(previous.request, binding) && sameConnection(previous.request.connection, connection)) return structuredClone(previous.request);
    // Inventory scheduling belongs to the caller; this also bounds admitted pending requests.
    if (!previous && (this.pending.size >= this.global || [...this.pending.values()].filter(item => item.request.openId === openId).length >= this.perUser)) return;
    const request = { ...binding, id: randomUUID(), connection: connectionIdentity(connection), expiresAt: this.now() + 2000 };
    this.pending.set(key, { request, current });
    return structuredClone(request);
  }
  private admitted(request: CatalogRequest): boolean {
    const pending = this.pending.get(metadataKey(request.openId, request.deviceId));
    return !!pending && pending.request.id === request.id && sameLifetime(pending.request, request)
      && sameConnection(pending.request.connection, request.connection) && pending.request.expiresAt > this.now()
      && this.live(request) && pending.current();
  }
  async accept(request: CatalogRequest, threads: unknown, complete = true): Promise<boolean> {
    if (!this.admitted(request)) return false;
    if (!complete || !validSummaries(threads)) { this.unavailable(request); return false; }
    const key = metadataKey(request.openId, request.deviceId);
    // Never persist arbitrary response payloads (history or credentials) as display inventory.
    const summaries = threads.map(({ id, name, status, backend, workspaceName }) => ({ id, name, status,
      ...(backend === undefined ? {} : { backend }), ...(workspaceName === undefined ? {} : { workspaceName }) }));
    try {
      const written = await this.file.mutate(data => {
        const old = data.devices[key];
        data.devices[key] = { ...(sameLifetime(old, request) ? old : {}), openId: request.openId, deviceId: request.deviceId,
          epoch: request.epoch, boundAt: request.boundAt,
          connection: { ...(sameLifetime(old, request) ? old.connection : {}), ...connectionIdentity(request.connection) },
          observedAt: this.now(), complete: true, threads: summaries.map(summary => {
            const prior = sameLifetime(old, request) ? old.threads.find(item => item.id === summary.id) : undefined;
            const { backend: _backend, workspaceName: _workspace, ...preserved } = prior ?? {};
            return { ...preserved, ...summary };
          }) };
        this.touch(key);
        this.bound(data);
      }, () => this.admitted(request));
      if (!written || !this.admitted(request)) return false;
      this.pending.delete(key);
      this.observe(request, 'complete');
      return true;
    } catch { this.unavailable(request); return false; }
  }
  unavailable(request: CatalogRequest): void {
    const key = metadataKey(request.openId, request.deviceId);
    if (this.pending.get(key)?.request.id !== request.id) return;
    this.pending.delete(key);
    this.observe(request, 'unavailable');
  }
  /** Memory-only display read: loaded snapshots are stale until accepted on this process. */
  view(openId: string, deviceId: string, connection?: CatalogConnection): DeviceCatalogView {
    this.expire();
    const key = metadataKey(openId, deviceId), raw = this.file.read()?.devices[key];
    const item = raw && this.live(raw) ? raw : undefined;
    if (item) this.touch(key);
    const snapshot = item ? { observedAt: item.observedAt, threads: item.threads } : {};
    if (!connection) return { state: 'offline', stale: true, ...snapshot };
    const pending = this.pending.get(key);
    if (pending && sameConnection(pending.request.connection, connection)) return { state: 'loading', stale: true, ...snapshot };
    const observed = this.observations.get(key);
    if (observed && this.live(observed.request) && sameConnection(observed.request.connection, connection)) {
      if (observed.state === 'unavailable') return { state: 'unavailable', stale: true, ...snapshot };
      if (item && sameConnection(item.connection, connection) && this.now() >= item.observedAt
        && this.now() - item.observedAt <= (this.options.freshMs ?? 30_000)) return { state: 'complete', stale: false, ...snapshot };
    }
    return { state: 'unknown', stale: true, ...snapshot };
  }
}

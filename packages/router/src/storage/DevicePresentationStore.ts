import { createHash } from 'crypto';
import { DeviceMetadataFile } from './DeviceMetadataFile';
import { metadataKey, record, sameLifetime, validLifetime, type BindingLifetime, type DeviceMetadataAuthority } from './DeviceMetadata';
import { isDeviceLabel, meaningfulDeviceName, resolveDeviceLabel, validateDeviceLabel } from '../binding/DeviceLabels';

export interface DevicePresentation extends BindingLifetime { suffix: string; alias?: string; hostname?: string }
export interface RecentDeviceRoute extends BindingLifetime { threadId: string; selectedAt: number }
interface PresentationData {
  version: 1;
  devices: Record<string, DevicePresentation>;
  recent: Record<string, RecentDeviceRoute[]>;
}
function valid(value: unknown): value is PresentationData {
  return record(value) && value.version === 1 && record(value.devices) && record(value.recent)
    && Object.entries(value.devices).every(([key, item]) => validLifetime(item) && key === metadataKey(item.openId, item.deviceId)
      && typeof item.suffix === 'string' && /^(?:[a-f0-9]{12}(?:[a-f0-9]{4}){0,13}|[a-f0-9]{64}-[1-9][0-9]{0,15})$/.test(item.suffix)
      && (item.alias === undefined || isDeviceLabel(item.alias)) && (item.hostname === undefined || isDeviceLabel(item.hostname)))
    && new Set(Object.values(value.devices).map(item => item.suffix)).size === Object.keys(value.devices).length
    && Object.entries(value.recent).every(([owner, items]) => Array.isArray(items) && items.length <= 20 && items.every(item =>
      validLifetime(item) && item.openId === owner && typeof item.threadId === 'string' && item.threadId.length > 0 && item.threadId.length <= 200
      && Number.isSafeInteger(item.selectedAt) && item.selectedAt >= 0));
}

/** Optional labels survive card-key rotation, but never an actual binding-lifetime change. */
export class DevicePresentationStore {
  private readonly file: DeviceMetadataFile<PresentationData>;
  constructor(filename: string, private readonly authority: DeviceMetadataAuthority,
    private readonly digest: (deviceId: string) => string = id => createHash('sha256').update(id).digest('hex')) {
    this.file = new DeviceMetadataFile(filename, () => ({ version: 1, devices: {}, recent: {} }), valid);
  }
  get available(): boolean { return this.file.available; }
  stop(): Promise<void> { return this.file.stop(); }
  async initialize(): Promise<boolean> { return this.file.initialize(); }
  private live(item: BindingLifetime): boolean {
    return sameLifetime(item, this.authority.lifetime(item.openId, item.deviceId, 'schedule'));
  }
  private pruneDraft(data: PresentationData): void {
    for (const [key, item] of Object.entries(data.devices)) if (!this.live(item)) delete data.devices[key];
    for (const [owner, routes] of Object.entries(data.recent)) {
      data.recent[owner] = routes.filter(item => this.live(item)).slice(0, 20);
      if (!data.recent[owner].length) delete data.recent[owner];
    }
  }
  /** Call after authoritative unbind; a failure cannot restore old label authority. */
  async prune(): Promise<boolean> { return this.file.mutate(data => { this.pruneDraft(data); }); }

  /** Call once after binding-store startup; failures leave basic routing and lists usable. */
  async allocateBindings(): Promise<boolean> {
    let allocated: BindingLifetime[] = [];
    try {
      return await this.file.mutate(data => {
        this.pruneDraft(data);
        allocated = this.authority.bindings();
        for (const binding of allocated) this.allocate(data, binding);
      }, () => allocated.every(binding => this.live(binding)));
    } catch { return false; }
  }
  /** Call after bind completion, or as an optional repair; never from rendering. */
  async allocateBinding(openId: string, deviceId: string): Promise<boolean> {
    const binding = this.authority.lifetime(openId, deviceId, 'schedule');
    if (!binding) return false;
    try { return await this.file.mutate(data => { this.pruneDraft(data); this.allocate(data, binding); }, () => this.live(binding)); }
    catch { return false; }
  }
  private allocate(data: PresentationData, binding: BindingLifetime): DevicePresentation {
    const key = metadataKey(binding.openId, binding.deviceId);
    const existing = data.devices[key];
    if (sameLifetime(existing, binding)) return existing;
    const digest = this.digest(binding.deviceId);
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid device label digest.');
    const used = new Set(Object.values(data.devices).map(item => item.suffix));
    let length = 12, suffix = digest.slice(0, length);
    while (used.has(suffix) && length < 64) { length += 4; suffix = digest.slice(0, length); }
    for (let n = 1; used.has(suffix); n++) suffix = `${digest}-${n}`;
    const item = { ...binding, suffix };
    data.devices[key] = item;
    return item;
  }
  get(openId: string, deviceId: string): DevicePresentation | undefined {
    const item = this.file.readSelected(data => data.devices[metadataKey(openId, deviceId)]);
    return item && this.live(item) ? item : undefined;
  }
  label(openId: string, deviceId: string, format: 'markdown' | 'plain' = 'markdown'): string {
    const binding = this.authority.lifetime(openId, deviceId, 'schedule');
    const item = this.get(openId, deviceId);
    const name = item?.alias ?? meaningfulDeviceName(binding?.deviceName) ?? item?.hostname;
    const duplicate = !!name && this.authority.bindings(openId).some(other => {
      if (other.openId !== openId || other.deviceId === deviceId) return false;
      const meta = this.get(openId, other.deviceId);
      return (meta?.alias ?? meaningfulDeviceName(other.deviceName) ?? meta?.hostname) === name;
    });
    return resolveDeviceLabel(deviceId, binding?.deviceName, item, duplicate, format);
  }
  resolveSelector(openId: string, selector: string): string | undefined {
    const matches = this.authority.bindings(openId).filter(item => item.openId === openId
      && (item.deviceId === selector || this.get(openId, item.deviceId)?.suffix === selector));
    return matches.length === 1 ? matches[0].deviceId : undefined;
  }
  /** Capture this lifetime when offering an alias form; never substitute a new binding on submit. */
  async setAlias(binding: BindingLifetime, alias: string | null, current = () => true): Promise<boolean> {
    const value = alias === null ? undefined : validateDeviceLabel(alias);
    return this.file.mutate(data => {
      this.pruneDraft(data);
      const item = this.allocate(data, binding);
      if (value === undefined) delete item.alias; else item.alias = value;
    }, () => this.live(binding) && current());
  }
  /** Only a caller-verified CURRENT key registration may enrich persistent hostname metadata. */
  async recordHostname(binding: BindingLifetime, hostname: unknown,
    proof: { authenticatedOwner: string; registrationId: string; current: () => boolean }): Promise<boolean> {
    if (!isDeviceLabel(hostname) || proof.authenticatedOwner !== binding.openId || !proof.registrationId) return false;
    try { return await this.file.mutate(data => {
      const existing = data.devices[metadataKey(binding.openId, binding.deviceId)];
      if (sameLifetime(existing, binding) && existing.hostname === hostname.trim()) return false;
      this.pruneDraft(data);
      this.allocate(data, binding).hostname = hostname.trim();
    }, () => this.live(binding) && proof.current()); } catch { return false; }
  }
  async recordRecent(binding: BindingLifetime, threadId: string, current = () => true): Promise<boolean> {
    if (!threadId || threadId.length > 200) throw new Error('Invalid recent thread ID.');
    return this.file.mutate(data => {
      this.pruneDraft(data);
      const previous = Object.hasOwn(data.recent, binding.openId) ? data.recent[binding.openId] : [];
      const existing = previous.find(item => item.deviceId === binding.deviceId && item.threadId === threadId);
      data.recent = { ...data.recent, [binding.openId]: [{ ...existing, ...binding, threadId, selectedAt: Date.now() },
        ...previous.filter(item => item.deviceId !== binding.deviceId || item.threadId !== threadId)].slice(0, 20) };
    }, () => this.live(binding) && current());
  }
  recent(openId: string): RecentDeviceRoute[] {
    const data = this.file.read();
    return (data && Object.hasOwn(data.recent, openId) ? data.recent[openId] : []).filter(item => this.live(item));
  }
}

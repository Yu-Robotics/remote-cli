import { isDeviceLabel } from '../binding/DeviceLabels';
import type { BindingLifetime, DeviceMetadataAuthority } from './DeviceMetadata';
import { IngressLimitError, INGRESS_LIMITS } from '../security/IngressAdmission';
import { BindingCode, DeviceBinding, UserBinding, LegacyUserBinding } from '../types';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createHash, randomUUID } from 'crypto';
import { reconcileCardThreads, validCardThread, type CardThreadAssociation, type CardThreadState } from './CardThreadState';

const FEISHU_MESSAGE_MAX_AGE_MS = 300_000;
const FEISHU_MESSAGE_CLOCK_SKEW_MS = 30_000;
export const THREAD_SWITCH_RECEIPT_LIMIT = 2048;
export const THREAD_SWITCH_RECEIPT_TTL_MS = 60 * 60 * 1000;
const THREAD_SWITCH_DIGEST = /^[a-f0-9]{64}$/;

interface StoreData {
  version: number;
  agyConfirmations?: { updatedAt: number; receipts: Record<string, number> };
  threadSwitchReceipts?: Record<string, number>;
  cardThreads?: CardThreadState;
  bindingCodes: Record<string, BindingCode>;
  userBindings: Record<string, UserBinding>;
  deviceToUserMap: Record<string, string>;
}

interface LegacyStoreData {
  bindingCodes: Record<string, BindingCode>;
  userBindings: Record<string, LegacyUserBinding>;
}

type ParsedStoreData = { kind: 'current'; data: StoreData } | { kind: 'legacy'; data: LegacyStoreData };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isDictionary<T>(value: unknown, entry: (value: unknown) => value is T): value is Record<string, T> {
  return isRecord(value) && Object.values(value).every(entry);
}

function isBindingCode(value: unknown): value is BindingCode {
  return isRecord(value) && isIdentifier(value.code) && isIdentifier(value.deviceId)
    && isTimestamp(value.createdAt) && isTimestamp(value.expiresAt)
    && (!Object.hasOwn(value, 'devicePublicKey') || isIdentifier(value.devicePublicKey))
    && (!Object.hasOwn(value, 'deviceName') || isDeviceLabel(value.deviceName));
}

function isLegacyBinding(value: unknown): value is LegacyUserBinding {
  return isRecord(value) && isIdentifier(value.openId) && isIdentifier(value.deviceId)
    && typeof value.deviceName === 'string' && isTimestamp(value.boundAt) && isTimestamp(value.lastActiveAt)
    && !Object.hasOwn(value, 'devices');
}

function isDeviceBinding(value: unknown): value is DeviceBinding {
  return isRecord(value) && isIdentifier(value.deviceId) && typeof value.deviceName === 'string'
    && isTimestamp(value.boundAt) && isTimestamp(value.lastActiveAt) && typeof value.isActive === 'boolean'
    && (!Object.hasOwn(value, 'requiresDeviceAuth') || typeof value.requiresDeviceAuth === 'boolean');
}

function isUserBinding(value: unknown): value is UserBinding {
  return isRecord(value) && isIdentifier(value.openId) && Array.isArray(value.devices)
    && value.devices.every(isDeviceBinding) && (value.activeDeviceId === null || isIdentifier(value.activeDeviceId))
    && isTimestamp(value.createdAt) && isTimestamp(value.updatedAt);
}

function parseStoreData(content: string, currentVersion: number): ParsedStoreData {
  const value: unknown = JSON.parse(content);
  if (isRecord(value) && value.version === currentVersion
    && isDictionary(value.bindingCodes, isBindingCode) && isDictionary(value.userBindings, isUserBinding)
    && isDictionary(value.deviceToUserMap, isIdentifier)) {
    return { kind: 'current', data: value as unknown as StoreData };
  }
  if (isRecord(value) && !Object.hasOwn(value, 'version')
    && isDictionary(value.bindingCodes, isBindingCode) && isDictionary(value.userBindings, isLegacyBinding)
    && (!Object.hasOwn(value, 'deviceBindings') || isDictionary(value.deviceBindings, isLegacyBinding))
    && (!Object.hasOwn(value, 'deviceToUserMap') || isDictionary(value.deviceToUserMap, isIdentifier))) {
    return { kind: 'legacy', data: value as unknown as LegacyStoreData };
  }
  throw new Error('Unsupported bindings data structure or version.');
}

type Draft = (current: StoreData) => StoreData | undefined;

export type DeviceThreadSelection =
  | { status: 'none' }
  | { status: 'valid'; threadId: string }
  | { status: 'invalid' };

interface PendingSave {
  createDraft: Draft;
  resolve: () => void;
  reject: (error: unknown) => void;
}

class ReplacementUncertainty extends Error {
  constructor(cause: unknown) {
    super('Bindings replacement completed, but durability could not be confirmed.', { cause });
  }
}

/** JSON file-based storage with serialized, durable-before-visible mutations. */
export class JsonStore {
  private storePath: string;
  private data: StoreData;
  private readonly selectionRevisions = new Map<string, number>();

  /** Ephemeral picker authority; ownership and persisted v1 schemas are independent. */
  getSelectionRevision(openId: string): number { this.assertReconciled(); return this.selectionRevisions.get(openId) ?? 0; }
  private saveTimer: NodeJS.Timeout | null = null;
  private pendingSaves: PendingSave[] = [];
  private writeTail: Promise<void> = Promise.resolve();
  private draining?: Promise<void>;
  private uncertainty?: Error;
  private invalidDataError?: Error;
  private readonly expiringCodes = new Set<string>();
  private readonly removingCards = new Set<string>();
  private readonly cardRemovalWrites = new Map<string, Promise<void>>();
  private readonly SAVE_DELAY: number;
  private static readonly CURRENT_VERSION = 1;

  constructor(storePath?: string, saveDelay = 1000) {
    this.storePath = storePath || path.join(os.homedir(), '.remote-cli-router', 'bindings.json');
    this.SAVE_DELAY = saveDelay;
    this.data = this.emptyData();
  }

  private emptyData(): StoreData {
    return { version: JsonStore.CURRENT_VERSION, bindingCodes: {}, userBindings: {}, deviceToUserMap: {} };
  }

  private assertReconciled(): void {
    if (this.uncertainty) throw this.uncertainty;
    if (this.invalidDataError) throw this.invalidDataError;
  }

  /** Initialize without replacing an unreadable or damaged existing file. */
  async initialize(): Promise<void> {
    this.assertReconciled();
    await fs.mkdir(path.dirname(this.storePath), { recursive: true });
    let content: string;
    try {
      content = await fs.readFile(this.storePath, 'utf-8');
    } catch (error: any) {
      if (error.code !== 'ENOENT') throw error;
      await this.commitImmediate(current => current);
      return;
    }

    let parsed: ParsedStoreData;
    try {
      parsed = parseStoreData(content, JsonStore.CURRENT_VERSION);
    } catch {
      // Parser diagnostics can quote private values from the original input.
      this.invalidDataError = new Error(
        'Bindings data is invalid or unsupported; the existing file was preserved. Correct or restore the file and restart the Router.',
      );
      throw this.invalidDataError;
    }
    if (parsed.kind === 'legacy') await this.migrateFromLegacy(parsed.data);
    else this.data = parsed.data;
    await this.commitImmediate(current => {
      const live = this.withoutExpiredBindingCodes(current) ?? current;
      const reconciled = this.withCardThreads(live);
      return JSON.stringify(reconciled) === JSON.stringify(current) ? undefined : reconciled;
    });
  }

  private async migrateFromLegacy(rawData: LegacyStoreData): Promise<void> {
    console.log('[JsonStore] Migrating legacy binding data to multi-device schema...');
    const legacyUserBindings = rawData.userBindings;
    const newUserBindings: Record<string, UserBinding> = Object.create(null);
    const deviceToUserMap: Record<string, string> = Object.create(null);
    const now = Date.now();

    for (const [openId, legacy] of Object.entries(legacyUserBindings)) {
      newUserBindings[openId] = {
        openId,
        devices: [{
          deviceId: legacy.deviceId, deviceName: legacy.deviceName, boundAt: legacy.boundAt,
          lastActiveAt: legacy.lastActiveAt, isActive: true,
        }],
        activeDeviceId: legacy.deviceId, createdAt: legacy.boundAt, updatedAt: now,
      };
      deviceToUserMap[legacy.deviceId] = openId;
    }
    const migrated: StoreData = {
      version: JsonStore.CURRENT_VERSION,
      bindingCodes: { ...rawData.bindingCodes },
      userBindings: newUserBindings,
      deviceToUserMap,
    };
    await this.commitImmediate(() => migrated);
    console.log(`[JsonStore] Migration complete. Migrated ${Object.keys(newUserBindings).length} user(s).`);
  }

  /** A peer or selected device may change between Feishu deliveries. A downgrade
   * must never turn a previously claimed event into an ordinary prompt. */
  mayForwardUnclaimedHumanMessage(id: string, createdAt: number): boolean {
    this.assertReconciled();
    const ledger = this.data.agyConfirmations;
    if (!ledger) return true;
    return createdAt > ledger.updatedAt - FEISHU_MESSAGE_MAX_AGE_MS && !Object.hasOwn(ledger.receipts, createHash('sha256').update(id).digest('hex'));
  }

  async consumeAgyConfirmation(id: string, createdAt: number): Promise<void> {
    await this.commitQueued(current => {
      const now = Date.now();
      const previous = current.agyConfirmations;
      const updatedAt = Math.max(now, previous?.updatedAt ?? now);
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(id) || !Number.isSafeInteger(createdAt) || createdAt > now + FEISHU_MESSAGE_CLOCK_SKEW_MS || createdAt <= updatedAt - FEISHU_MESSAGE_MAX_AGE_MS
        || previous !== undefined && (!previous || !Number.isSafeInteger(previous.updatedAt) || previous.updatedAt > now + FEISHU_MESSAGE_CLOCK_SKEW_MS
          || !isRecord(previous.receipts) || Object.entries(previous.receipts).some(([key, time]) =>
            !/^[a-f0-9]{64}$/.test(key) || !Number.isSafeInteger(time) || time > previous.updatedAt + FEISHU_MESSAGE_CLOCK_SKEW_MS))) {
        throw new Error('The AGY confirmation is invalid or expired.');
      }
      const receipts = Object.fromEntries(Object.entries(previous?.receipts ?? {}).filter(([, time]) => time > updatedAt - FEISHU_MESSAGE_MAX_AGE_MS));
      const key = createHash('sha256').update(id).digest('hex');
      if (Object.hasOwn(receipts, key) || Object.keys(receipts).length >= 4096) throw new Error('This Feishu message was already claimed or message receipt storage is full.');
      receipts[key] = createdAt;
      return { ...current, agyConfirmations: { updatedAt, receipts } };
    });
  }

  async setBindingCode(code: string, bindingCode: BindingCode): Promise<void> {
    const copy = { ...bindingCode };
    await this.scheduleSave(current => {
      const live = this.withoutExpiredBindingCodes(current) ?? current;
      const codes = Object.values(live.bindingCodes);
      if (codes.length >= INGRESS_LIMITS.bindings
        || codes.filter(item => item.deviceId === copy.deviceId).length >= INGRESS_LIMITS.bindingsPerDevice) {
        throw new IngressLimitError();
      }
      return { ...live, bindingCodes: { ...live.bindingCodes, [code]: copy } };
    });
  }

  getBindingCode(code: string): BindingCode | null {
    this.assertReconciled();
    const bindingCode = this.data.bindingCodes[code];
    if (!bindingCode) return null;
    if (Date.now() > bindingCode.expiresAt) {
      this.scheduleExpiry(code);
      return null;
    }
    return { ...bindingCode };
  }

  private scheduleExpiry(code: string): void {
    if (this.expiringCodes.has(code)) return;
    this.expiringCodes.add(code);
    const operation = this.scheduleSave(current => {
      const candidate = current.bindingCodes[code];
      if (!candidate || Date.now() <= candidate.expiresAt) return undefined;
      const bindingCodes = { ...current.bindingCodes };
      delete bindingCodes[code];
      return { ...current, bindingCodes };
    });
    const settled = () => { this.expiringCodes.delete(code); };
    void operation.then(settled, settled);
    this.reportBackgroundSave(operation);
  }

  async deleteBindingCode(code: string): Promise<void> {
    await this.scheduleSave(current => {
      if (!current.bindingCodes[code]) return undefined;
      const bindingCodes = { ...current.bindingCodes };
      delete bindingCodes[code];
      return { ...current, bindingCodes };
    });
  }

  async setUserBinding(openId: string, binding: UserBinding, admission?: {
    beforeWrite(): void;
    committed(epochs: ReadonlyMap<string, string>): void;
  }): Promise<void> {
    const copy: UserBinding = { ...binding, devices: binding.devices.map(device => ({ ...device })) };
    let savedEpochs: Map<string, string> | undefined;
    // Interactive admission uses the same FIFO without the background debounce.
    const save = admission ? this.commitQueued.bind(this) : this.scheduleSave.bind(this);
    await save(current => {
      admission?.beforeWrite();
      const deviceToUserMap = { ...current.deviceToUserMap };
      for (const device of copy.devices) deviceToUserMap[device.deviceId] = openId;
      const draft = this.withCardThreads({ ...current, userBindings: { ...current.userBindings, [openId]: copy }, deviceToUserMap });
      if (admission) savedEpochs = new Map(copy.devices.map(device => [device.deviceId, draft.cardThreads!.generations[device.deviceId].epoch]));
      return draft;
    });
    if (savedEpochs) admission!.committed(savedEpochs);
  }

  getUserBinding(openId: string): UserBinding | null {
    this.assertReconciled();
    const binding = this.data.userBindings[openId];
    return binding ? { ...binding, devices: binding.devices.map(device => ({ ...device })) } : null;
  }

  getDeviceThreadSelection(openId: string, deviceId: string): DeviceThreadSelection {
    this.assertReconciled();
    const device = this.data.userBindings[openId]?.devices.find(item => item.deviceId === deviceId);
    if (!device || !Object.hasOwn(device, 'selectedThreadId')) return { status: 'none' };
    const value = (device as { selectedThreadId?: unknown }).selectedThreadId;
    return typeof value === 'string' && value.length > 0 && value.length <= 200
      ? { status: 'valid', threadId: value }
      : { status: 'invalid' };
  }

  hasThreadSwitchReceipt(digest: string): boolean {
    this.assertReconciled();
    const receipts = this.data.threadSwitchReceipts;
    return !!receipts && Object.hasOwn(receipts, digest)
      && Number.isSafeInteger(receipts[digest]) && receipts[digest] > Date.now();
  }

  private withSwitchReceipts(current: StoreData, hash?: string, superseded: string[] = []): StoreData | undefined {
    if (hash !== undefined && !THREAD_SWITCH_DIGEST.test(hash)) throw new Error('Invalid thread switch receipt.');
    if (hash && this.hasThreadSwitchReceipt(hash)) return;
    const now = Date.now();
    const recent = Object.entries(current.threadSwitchReceipts ?? {}).filter(([key, expiry]) =>
      THREAD_SWITCH_DIGEST.test(key) && Number.isSafeInteger(expiry) && expiry > now);
    const receipts = new Map(recent);
    for (const previous of superseded) {
      if (THREAD_SWITCH_DIGEST.test(previous) && !receipts.has(previous)) receipts.set(previous, now + THREAD_SWITCH_RECEIPT_TTL_MS);
    }
    if (hash) receipts.set(hash, now + THREAD_SWITCH_RECEIPT_TTL_MS);
    return { ...current, threadSwitchReceipts: Object.fromEntries([...receipts].slice(-THREAD_SWITCH_RECEIPT_LIMIT)) };
  }

  /** Consume a delivery once when it cannot be recorded as part of a selection commit. */
  async consumeThreadDelivery(hash: string): Promise<boolean> {
    let accepted = false;
    await this.commitQueued(current => {
      const stamped = this.withSwitchReceipts(current, hash);
      accepted = !!stamped;
      return stamped;
    });
    return accepted;
  }

  /** Prompt, FIFO preference mutation against the latest committed binding state. */
  async setDeviceThreadSelection(openId: string, deviceId: string, threadId: string | null,
    options: { expectedThreadId?: string; requireActive?: boolean; activate?: boolean; guard?: () => boolean;
      onCommitAdmitted?: () => void; switchEventHash?: string; superseded?: string[] } = {}): Promise<boolean> {
    if (threadId !== null && (typeof threadId !== 'string' || threadId.length === 0 || threadId.length > 200)) {
      throw new Error('Invalid selected thread ID.');
    }
    let matches = true;
    await this.commitQueued(current => {
      if (options.guard && !options.guard()) {
        matches = false;
        return undefined;
      }
      const binding = current.userBindings[openId];
      const device = binding?.devices.find(item => item.deviceId === deviceId);
      if (!binding || !device || current.deviceToUserMap[deviceId] !== openId) throw new Error('Device is no longer bound to this user.');
      if ((options.requireActive && binding.activeDeviceId !== deviceId)
        || (options.expectedThreadId !== undefined && device.selectedThreadId !== options.expectedThreadId)) {
        matches = false;
        return undefined;
      }
      // Store only bounded, expiring digests, atomically with the verified selection.
      // A fresh click on the current target must also survive restart as a consumed event.
      const hash = options.switchEventHash;
      if (hash !== undefined || options.superseded?.length) {
        const stamped = this.withSwitchReceipts(current, hash, options.superseded);
        if (!stamped) { matches = false; return undefined; }
        current = stamped;
      } else if ((!options.activate || binding.activeDeviceId === deviceId) && (device.selectedThreadId === threadId
        || (threadId === null && !Object.hasOwn(device, 'selectedThreadId')))) return undefined;
      const devices = binding.devices.map(original => {
        const item = options.activate ? { ...original, isActive: original.deviceId === deviceId } : original;
        if (item.deviceId !== deviceId) return { ...item };
        if (threadId !== null) return { ...item, selectedThreadId: threadId };
        const { selectedThreadId: _removed, ...withoutSelection } = item;
        return withoutSelection;
      });
      const draft = { ...current, userBindings: { ...current.userBindings,
        [openId]: { ...binding, devices, ...(options.activate ? { activeDeviceId: deviceId } : {}), updatedAt: Date.now() } } };
      // All guards ran inside the FIFO. No await separates admission from writeSnapshot.
      // From here cancellation cannot undo the eventual rename/fsync; consumers must
      // await durability or acknowledge an uncertain outcome instead of claiming cancellation.
      options.onCommitAdmitted?.();
      return draft;
    });
    return matches;
  }

  /** Atomic device-only preference change; selected threads and ownership epochs survive. */
  async setActiveDevice(openId: string, deviceId: string, guard = () => true, onCommitAdmitted?: () => void,
    onCommitted?: (epochs: ReadonlyMap<string, string>, selectionRevision: number) => void): Promise<boolean> {
    let committed = false;
    let selectionRevision = 0;
    let savedEpochs: Map<string, string> | undefined;
    await this.commitQueued(current => {
      if (!guard()) return;
      const binding = current.userBindings[openId];
      if (!binding?.devices.some(device => device.deviceId === deviceId) || current.deviceToUserMap[deviceId] !== openId) return;
      committed = true;
      selectionRevision = this.getSelectionRevision(openId) + (binding.activeDeviceId === deviceId ? 0 : 1);
      if (onCommitted) savedEpochs = new Map(binding.devices.map(device => [device.deviceId, current.cardThreads!.generations[device.deviceId].epoch]));
      if (binding.activeDeviceId === deviceId) return;
      onCommitAdmitted?.();
      return { ...current, userBindings: { ...current.userBindings, [openId]: { ...binding,
        activeDeviceId: deviceId, updatedAt: Date.now(),
        devices: binding.devices.map(device => ({ ...device, isActive: device.deviceId === deviceId })) } } };
    });
    if (savedEpochs) onCommitted!(savedEpochs, selectionRevision);
    return committed;
  }

  /** Sidecars must check this live authority on every read and before replacement. */
  getBindingLifetime(openId: string, deviceId: string, scope: 'card' | 'schedule'): BindingLifetime | undefined {
    this.assertReconciled();
    const device = this.data.userBindings[openId]?.devices.find(item => item.deviceId === deviceId);
    const epoch = this.getCardThreadEpoch(openId, deviceId, scope);
    if (!device || !epoch || this.data.deviceToUserMap[deviceId] !== openId) return;
    const owners = Object.values(this.data.userBindings).filter(binding => binding.devices.some(item => item.deviceId === deviceId));
    if (owners.length !== 1) return;
    return { openId, deviceId, epoch, boundAt: device.boundAt, deviceName: device.deviceName };
  }

  readonly metadataAuthority: DeviceMetadataAuthority = {
    lifetime: (owner, device, scope) => this.getBindingLifetime(owner, device, scope),
    bindings: openId => (openId === undefined ? this.listBoundUserIds() : [openId]).flatMap(owner => (this.getUserBinding(owner)?.devices ?? [])
      .flatMap(device => { const lifetime = this.getBindingLifetime(owner, device.deviceId, 'schedule'); return lifetime ? [lifetime] : []; })),
  };

  listBoundUserIds(): string[] {
    this.assertReconciled();
    return Object.keys(this.data.userBindings).filter(id => this.data.userBindings[id].devices.length > 0);
  }

  getUserByDeviceId(deviceId: string): string | null {
    this.assertReconciled();
    return this.data.deviceToUserMap[deviceId] || null;
  }

  async setDeviceToUserMap(deviceId: string, openId: string): Promise<void> {
    await this.scheduleSave(current => this.withCardThreads({ ...current,
      deviceToUserMap: { ...current.deviceToUserMap, [deviceId]: openId } }));
  }

  async removeDeviceToUserMap(deviceId: string): Promise<void> {
    await this.scheduleSave(current => {
      if (!current.deviceToUserMap[deviceId]) return undefined;
      const deviceToUserMap = { ...current.deviceToUserMap };
      delete deviceToUserMap[deviceId];
      return this.withCardThreads({ ...current, deviceToUserMap });
    });
  }

  /** Remove both ownership representations and select any replacement active device in one snapshot. */
  async unbindDevice(openId: string, deviceId: string): Promise<boolean> {
    let removed = false;
    await this.commitQueued(current => {
      const binding = current.userBindings[openId];
      const deviceIndex = binding?.devices.findIndex(device => device.deviceId === deviceId) ?? -1;
      if (!binding || deviceIndex < 0) return undefined;
      const devices = binding.devices.filter(device => device.deviceId !== deviceId).map(device => ({ ...device }));
      const deviceToUserMap = { ...current.deviceToUserMap };
      if (deviceToUserMap[deviceId] === openId) delete deviceToUserMap[deviceId];
      const userBindings = { ...current.userBindings };
      if (devices.length === 0) delete userBindings[openId];
      else {
        let activeDeviceId = binding.activeDeviceId;
        if (activeDeviceId === deviceId) {
          devices[0] = { ...devices[0], isActive: true };
          activeDeviceId = devices[0].deviceId;
        }
        userBindings[openId] = { ...binding, devices, activeDeviceId, updatedAt: Date.now() };
      }
      removed = true;
      return this.withCardThreads({ ...current, userBindings, deviceToUserMap });
    });
    return removed;
  }

  async deleteUserBinding(openId: string): Promise<void> {
    await this.commitQueued(current => {
      const binding = current.userBindings[openId];
      if (!binding) return undefined;
      const deviceToUserMap = { ...current.deviceToUserMap };
      for (const device of binding.devices) {
        if (deviceToUserMap[device.deviceId] === openId) delete deviceToUserMap[device.deviceId];
      }
      const userBindings = { ...current.userBindings };
      delete userBindings[openId];
      return this.withCardThreads({ ...current, userBindings, deviceToUserMap });
    });
  }

  private withCardThreads(current: StoreData, invalidate?: Set<string>): StoreData {
    return { ...current, cardThreads: reconcileCardThreads(current.cardThreads, current.userBindings,
      current.deviceToUserMap, invalidate) };
  }

  getCardThreadEpoch(openId: string, deviceId: string, scope: 'card' | 'schedule' = 'card'): string {
    this.assertReconciled();
    const owner = this.data.cardThreads?.generations[deviceId];
    if (!owner || owner.openId !== openId) return '';
    return scope === 'schedule' ? owner.scheduleEpoch ?? owner.epoch : owner.epoch;
  }

  getCardThread(cardId: string): Readonly<CardThreadAssociation> | undefined {
    this.assertReconciled();
    if (this.removingCards.has(cardId)) return undefined;
    const cards = this.data.cardThreads?.cards;
    const entry = cards && Object.hasOwn(cards, cardId) ? cards[cardId] : undefined;
    if (!entry || !validCardThread(cardId, entry) || this.getCardThreadEpoch(entry.openId, entry.deviceId) !== entry.epoch) return undefined;
    return entry;
  }

  async setCardThread(cardId: string, entry: CardThreadAssociation, guard: () => boolean = () => true): Promise<void> {
    const copy = { ...entry };
    await this.commitQueued(current => {
      if (this.removingCards.has(cardId) || !guard() || !validCardThread(cardId, copy)) return undefined;
      const state = current.cardThreads;
      const owner = state?.generations[copy.deviceId];
      if (!state || owner?.openId !== copy.openId || owner.epoch !== copy.epoch) return undefined;
      const previous = Object.hasOwn(state.cards, cardId) ? state.cards[cardId] : undefined;
      if (previous && (previous.openId !== copy.openId || previous.deviceId !== copy.deviceId || previous.epoch !== copy.epoch)) return undefined;
      const card = { ...copy, expiresAt: Math.min(previous?.expiresAt ?? copy.expiresAt, copy.expiresAt) };
      return this.withCardThreads({ ...current, cardThreads: { ...state, cards: { ...state.cards, [cardId]: card } } });
    });
  }

  removeCardThread(cardId: string): Promise<void> {
    const existing = this.cardRemovalWrites.get(cardId);
    if (existing) return existing;
    this.removingCards.add(cardId);
    const write = this.commitQueued(current => {
      const state = current.cardThreads;
      if (!state || !Object.hasOwn(state.cards, cardId)) return undefined;
      const cards = { ...state.cards };
      delete cards[cardId];
      return { ...current, cardThreads: { ...state, cards } };
    }).then(() => {
      this.removingCards.delete(cardId);
    }).finally(() => {
      this.cardRemovalWrites.delete(cardId);
    });
    this.cardRemovalWrites.set(cardId, write);
    return write;
  }

  /** Keep failed removals unreadable, and retry them at maintenance/shutdown boundaries. */
  private async retryCardRemovals(): Promise<void> {
    const results = await Promise.allSettled([...this.removingCards].map(id => this.removeCardThread(id)));
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }

  async invalidateDeviceCards(deviceId: string): Promise<void> {
    await this.commitQueued(current => this.withCardThreads(current, new Set([deviceId])));
  }

  async pruneCardThreads(): Promise<void> {
    await this.retryCardRemovals();
    await this.commitQueued(current => {
      const next = this.withCardThreads(current);
      return JSON.stringify(next.cardThreads) === JSON.stringify(current.cardThreads) ? undefined : next;
    });
  }

  async updateLastActive(openId: string): Promise<void> {
    const now = Date.now();
    await this.scheduleSave(current => {
      const binding = current.userBindings[openId];
      if (!binding?.activeDeviceId) return undefined;
      const device = binding.devices.find(item => item.deviceId === binding.activeDeviceId);
      if (!device) return undefined;
      const updated: UserBinding = { ...binding, updatedAt: now,
        devices: binding.devices.map(item => item.deviceId === device.deviceId ? { ...item, lastActiveAt: now } : { ...item }) };
      return { ...current, userBindings: { ...current.userBindings, [openId]: updated } };
    });
  }

  private withoutExpiredBindingCodes(current: StoreData): StoreData | undefined {
    const now = Date.now();
    const bindingCodes = { ...current.bindingCodes };
    let changed = false;
    for (const [code, bindingCode] of Object.entries(bindingCodes)) {
      if (now > bindingCode.expiresAt) {
        delete bindingCodes[code];
        changed = true;
      }
    }
    return changed ? { ...current, bindingCodes } : undefined;
  }

  /** Capture inputs at admission, but compute drafts only against prior committed state. */
  private scheduleSave(createDraft: Draft): Promise<void> {
    if (this.invalidDataError) return Promise.reject(this.invalidDataError);
    return new Promise<void>((resolve, reject) => {
      this.pendingSaves.push({ createDraft, resolve, reject });
      if (this.saveTimer) clearTimeout(this.saveTimer);
      this.saveTimer = setTimeout(() => {
        this.saveTimer = null;
        this.reportBackgroundSave(this.drainSaves());
      }, this.SAVE_DELAY);
    });
  }

  private reportBackgroundSave(operation: Promise<void>): void {
    void operation.catch(error => console.error('Failed to save bindings data:', error));
  }

  private drainSaves(): Promise<void> {
    if (this.draining) return this.draining;
    const draining = (async () => {
      const errors: unknown[] = [];
      while (this.pendingSaves.length > 0) {
        const writes = this.admitPendingSaves();
        const results = await Promise.allSettled(writes);
        for (const result of results) if (result.status === 'rejected') errors.push(result.reason);
      }
      await this.writeTail;
      if (errors.length > 0) throw errors[0];
    })();
    this.draining = draining;
    const clear = () => { if (this.draining === draining) this.draining = undefined; };
    void draining.then(clear, clear);
    return draining;
  }

  /** Move admitted debounced writes into the shared FIFO before an immediate write. */
  private admitPendingSaves(): Promise<void>[] {
    const batch = this.pendingSaves.splice(0);
    return batch.map(request => {
      const write = this.enqueueWrite(request.createDraft);
      void write.then(request.resolve, request.reject);
      return write;
    });
  }

  private commitImmediate(createDraft: Draft): Promise<void> {
    return this.enqueueWrite(createDraft);
  }

  private commitQueued(createDraft: Draft): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.admitPendingSaves();
    return this.enqueueWrite(createDraft);
  }

  private enqueueWrite(createDraft: Draft): Promise<void> {
    const write = this.writeTail.then(async () => {
      this.assertReconciled();
      const draft = createDraft(this.data);
      if (!draft) return;
      try {
        await this.writeSnapshot(draft);
      } catch (error) {
        if (error instanceof ReplacementUncertainty) {
          this.uncertainty = new Error(
            'Bindings disk state is uncertain after replacement. Authentication and writes are blocked until a new JsonStore reconciles the file.',
            { cause: error },
          );
          throw this.uncertainty;
        }
        throw error;
      }
      // Publication is authoritative only after replacement and required fsyncs succeed.
      for (const owner of new Set([...Object.keys(this.data.userBindings), ...Object.keys(draft.userBindings)])) {
        const route = (data: StoreData) => {
          const binding = Object.hasOwn(data.userBindings, owner) ? data.userBindings[owner] : undefined;
          return JSON.stringify([binding?.activeDeviceId, binding?.devices.map(d => [d.deviceId, d.selectedThreadId])]);
        };
        if (route(this.data) !== route(draft)) this.selectionRevisions.set(owner, this.getSelectionRevision(owner) + 1);
      }
      this.data = draft;
    });
    this.writeTail = write.catch(() => undefined);
    return write;
  }

  /** Atomically replace the file, distinguishing pre-replacement and uncertain failures. */
  private async writeSnapshot(snapshot: StoreData): Promise<void> {
    const temporary = `${this.storePath}.${randomUUID()}.tmp`;
    let handle: fs.FileHandle | undefined;
    let replaced = false;
    try {
      handle = await fs.open(temporary, 'wx', 0o600);
      await handle.writeFile(JSON.stringify(snapshot, null, 2), 'utf-8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(temporary, this.storePath);
      replaced = true;
      // Windows does not support directory handles/fsync through this portable path.
      if (process.platform !== 'win32') {
        const directory = await fs.open(path.dirname(this.storePath), 'r');
        try { await directory.sync(); } finally { await directory.close(); }
      }
    } catch (error) {
      if (replaced) throw new ReplacementUncertainty(error);
      throw error;
    } finally {
      if (handle) await handle.close().catch(() => undefined);
      await fs.rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  /** Drain accepted writes, including writes admitted while an earlier flush waits. */
  async flush(): Promise<void> {
    const blocked = this.uncertainty ?? this.invalidDataError;
    const errors: unknown[] = blocked ? [blocked] : [];
    do {
      if (this.saveTimer) {
        clearTimeout(this.saveTimer);
        this.saveTimer = null;
      }
      try { await this.drainSaves(); } catch (error) { errors.push(error); }
    } while (this.saveTimer || this.pendingSaves.length > 0);
    try { await this.retryCardRemovals(); } catch (error) { errors.push(error); }
    if (errors.length > 0) throw errors[0];
  }

  async clear(): Promise<void> {
    await this.scheduleSave(current => ({ ...this.emptyData(),
      ...(current.agyConfirmations && { agyConfirmations: current.agyConfirmations }) }));
  }

  getStats(): { bindingCodes: number; userBindings: number; devices: number } {
    this.assertReconciled();
    return {
      bindingCodes: Object.keys(this.data.bindingCodes).length,
      userBindings: Object.keys(this.data.userBindings).length,
      devices: Object.keys(this.data.deviceToUserMap).length,
    };
  }
}

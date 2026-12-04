// Frozen pre-feature v1 reader predicates and card reconciliation from checkpoint 856910989a4e0e414c76e4698de35fb4b5758915.
// Intentionally independent of the current reader to exercise binary downgrade compatibility.
import type { BindingCode, DeviceBinding, UserBinding, LegacyUserBinding } from '../../src/types';
import { randomUUID } from 'crypto';
interface StoreData {
  version: number;
  agyConfirmations?: { updatedAt: number; receipts: Record<string, number> };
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
    && (!Object.hasOwn(value, 'devicePublicKey') || isIdentifier(value.devicePublicKey));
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

export function parseStoreData(content: string, currentVersion: number): ParsedStoreData {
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

export const CARD_THREAD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_CARD_THREADS = 10_000;
export const MAX_DEVICE_CARD_THREADS = 2_000;

export interface CardThreadAssociation {
  threadId: string;
  deviceId: string;
  openId: string;
  epoch: string;
  expiresAt: number;
  queueId?: string;
}

export interface CardThreadState {
  version: 1;
  generations: Record<string, { openId: string; epoch: string; scheduleEpoch?: string }>;
  cards: Record<string, CardThreadAssociation>;
}

const record = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const identifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200;
const epoch = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);

export function validCardThread(cardId: string, value: unknown, now = Date.now()): value is CardThreadAssociation {
  return identifier(cardId) && record(value) && identifier(value.threadId) && identifier(value.deviceId)
    && identifier(value.openId) && epoch(value.epoch) && Number.isSafeInteger(value.expiresAt)
    && value.expiresAt > now && value.expiresAt <= now + CARD_THREAD_TTL_MS
    && (value.queueId === undefined || (identifier(value.queueId) && !/\s/.test(value.queueId)));
}

/** Optional routing metadata is disposable; malformed authority is never reconstructed from cards. */
export function reconcileCardThreads(raw: unknown, bindings: Record<string, UserBinding>,
  deviceOwners: Record<string, string>, invalidate = new Set<string>()): CardThreadState {
  const valid = record(raw) && raw.version === 1 && record(raw.generations) && record(raw.cards)
    && Object.values(raw.generations).every(value => record(value) && identifier(value.openId) && epoch(value.epoch));
  const generations: CardThreadState['generations'] = Object.create(null);
  const owners = new Map<string, string[]>();
  for (const [openId, binding] of Object.entries(bindings)) {
    for (const device of binding.devices) owners.set(device.deviceId, [...(owners.get(device.deviceId) ?? []), openId]);
  }
  for (const [deviceId, candidates] of owners) {
    const openId = candidates[0];
    if (candidates.length !== 1 || deviceOwners[deviceId] !== openId) continue;
    const previous = valid && Object.hasOwn(raw.generations, deviceId) ? raw.generations[deviceId] : undefined;
    generations[deviceId] = previous?.openId === openId && !invalidate.has(deviceId)
      ? { openId, epoch: previous.epoch } : { openId, epoch: randomUUID() };
    if (previous?.openId === openId) {
      const scheduleEpoch = previous.scheduleEpoch === undefined ? previous.epoch
        : epoch(previous.scheduleEpoch) ? previous.scheduleEpoch : randomUUID();
      if (generations[deviceId].epoch !== scheduleEpoch) generations[deviceId].scheduleEpoch = scheduleEpoch;
    }
  }
  const cards: CardThreadState['cards'] = Object.create(null);
  const counts = new Map<string, number>();
  let total = 0;
  if (valid) {
    // Keep the newest original expirations. Reloading and updating never extend a card's lifetime.
    const entries = Object.entries(raw.cards).filter((item): item is [string, CardThreadAssociation] => validCardThread(item[0], item[1]))
      .sort((a, b) => b[1].expiresAt - a[1].expiresAt);
    for (const [id, entry] of entries) {
      const owner = generations[entry.deviceId];
      const count = counts.get(entry.deviceId) ?? 0;
      if (!owner || owner.openId !== entry.openId || owner.epoch !== entry.epoch || count >= MAX_DEVICE_CARD_THREADS) continue;
      if (total >= MAX_CARD_THREADS) break;
      total++;
      cards[id] = Object.keys(entry).length === (entry.queueId === undefined ? 5 : 6) ? entry : {
        threadId: entry.threadId, deviceId: entry.deviceId, openId: entry.openId, epoch: entry.epoch,
        expiresAt: entry.expiresAt, ...(entry.queueId === undefined ? {} : { queueId: entry.queueId }) };
      counts.set(entry.deviceId, count + 1);
    }
  }
  return { version: 1, generations, cards };
}

import { createHash } from 'crypto';
import { MAX_THREADS } from '../types';
import { CARD_THREAD_TTL_MS, MAX_CARD_THREADS, MAX_DEVICE_CARD_THREADS } from './CardThreadState';
import { record, sameLifetime, type BindingLifetime } from './DeviceMetadata';
import { DeviceMetadataFile } from './DeviceMetadataFile';
import type { JsonStore } from './JsonStore';

type Device = Pick<BindingLifetime, 'deviceId' | 'epoch' | 'boundAt'>;
interface SelectionCard {
  owner: string;
  token: string;
  expiresAt: number;
  source: Device | null;
  targets: (Device & { threads: string[] })[];
}
interface SelectionData { version: 1; cards: Record<string, SelectionCard> }

const digest = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('base64url');
const identifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200;
const device = ({ deviceId, epoch, boundAt }: Device): Device => ({ deviceId, epoch, boundAt });
const validDevice = (value: unknown): boolean => record(value) && identifier(value.deviceId)
  && identifier(value.epoch) && Number.isSafeInteger(value.boundAt) && value.boundAt >= 0;
const valid = (value: unknown): value is SelectionData => record(value) && value.version === 1 && record(value.cards)
  && Object.entries(value.cards).every(([key, card]) => /^[\w-]{43}$/.test(key) && record(card)
    && identifier(card.owner) && identifier(card.token) && Number.isSafeInteger(card.expiresAt)
    && (card.source === null || validDevice(card.source))
    && Array.isArray(card.targets) && card.targets.length <= 5 && card.targets.every((item: unknown) =>
      record(item) && validDevice(item) && Array.isArray(item.threads) && item.threads.length <= MAX_THREADS
      && item.threads.every(identifier)));

/** Stable across repaints of one card. A digest alone never authorizes a switch. */
export function selectionId(token: string, binding: BindingLifetime, threadId: string): string {
  return digest(token, binding.openId, binding.deviceId, binding.epoch, binding.boundAt, threadId).slice(0, 32);
}

/** Only exact selection targets survive a restart. Never store reply bodies or management operations. */
export class ThreadSelectionCards {
  private readonly file: DeviceMetadataFile<SelectionData>;
  constructor(filename: string, private readonly store: JsonStore) {
    this.file = new DeviceMetadataFile(filename, () => ({ version: 1, cards: {} }), valid);
  }
  async initialize(): Promise<boolean> {
    if (!await this.file.initialize()) return false;
    return this.file.mutate(data => this.prune(data)).then(() => true, () => false);
  }
  stop(): Promise<void> { return this.file.stop(); }

  private prune(data: SelectionData): boolean {
    const now = Date.now(), counts = new Map<string, number>();
    let total = 0, bytes = 0, changed = false;
    for (const [key, card] of Object.entries(data.cards).reverse()) {
      const count = counts.get(card.owner) ?? 0;
      const size = Buffer.byteLength(JSON.stringify(card)) + key.length + 6;
      if (card.expiresAt <= now || card.expiresAt > now + CARD_THREAD_TTL_MS || total >= MAX_CARD_THREADS
        || count >= MAX_DEVICE_CARD_THREADS || bytes + size > 32 * 1024 * 1024) {
        delete data.cards[key]; changed = true;
      } else {
        counts.set(card.owner, count + 1); total++; bytes += size;
      }
    }
    return changed;
  }

  async remember(owner: string, cardId: string, token: string, expiresAt: number, source: BindingLifetime | undefined,
    offers: Iterable<{ op: string; binding?: BindingLifetime; threadId?: string }>, current: () => boolean): Promise<void> {
    if (!this.file.available || !current()) return;
    const key = digest(owner, cardId);
    const targets = new Map<string, SelectionCard['targets'][number]>();
    for (const offer of offers) {
      const { binding, threadId } = offer;
      if (offer.op !== 'select' || !binding || binding.openId !== owner || !threadId) continue;
      const group = targets.get(binding.deviceId) ?? { ...device(binding), threads: [] };
      group.threads.push(threadId);
      targets.set(binding.deviceId, group);
    }
    const card: SelectionCard = { owner, token, expiresAt, source: source ? device(source) : null, targets: [...targets.values()] };
    const existing = this.file.readSelected(data => data.cards[key]);
    if (existing) card.expiresAt = Math.min(existing.expiresAt, expiresAt);
    if (!existing && !targets.size || JSON.stringify(existing) === JSON.stringify(card)) return;
    await this.file.mutate(data => {
      const previous = data.cards[key];
      if (previous) card.expiresAt = Math.min(previous.expiresAt, card.expiresAt);
      delete data.cards[key];
      if (targets.size) data.cards[key] = card;
      this.prune(data);
    }, current);
  }

  resolve(owner: string, cardId: string, token: string, op: string): { binding: BindingLifetime; threadId: string } | undefined {
    if (!identifier(owner) || !identifier(cardId) || !identifier(token) || !identifier(op)) return;
    const card = this.file.readSelected(data => data.cards[digest(owner, cardId)]);
    const now = Date.now();
    if (!card || card.owner !== owner || card.token !== token || card.expiresAt <= now
      || card.expiresAt > now + CARD_THREAD_TTL_MS) return;
    const live = (saved: Device) => sameLifetime({ ...saved, openId: owner },
      this.store.getBindingLifetime(owner, saved.deviceId, 'card'));
    if (card.source) {
      const origin = this.store.getCardThread(cardId);
      if (!origin || origin.openId !== owner || origin.deviceId !== card.source.deviceId
        || origin.epoch !== card.source.epoch || !live(card.source)) return;
    }
    for (const target of card.targets) {
      if (!live(target)) continue;
      const binding = { ...device(target), openId: owner };
      const threadId = target.threads.find(id => selectionId(token, binding, id) === op);
      if (threadId) return { binding, threadId };
    }
  }
}

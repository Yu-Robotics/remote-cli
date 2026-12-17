import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BindingManager } from '../src/binding/BindingManager';
import { JsonStore } from '../src/storage/JsonStore';
import { CARD_THREAD_TTL_MS, MAX_DEVICE_CARD_THREADS } from '../src/storage/CardThreadState';
import { selectionId, ThreadSelectionCards } from '../src/storage/ThreadSelectionCards';

describe('retained thread selections', () => {
  let root: string, file: string, store: JsonStore, bindings: BindingManager, choices: ThreadSelectionCards;
  const owner = 'user', card = 'card', token = 'token';
  const lifetime = (id: string) => store.getBindingLifetime(owner, id, 'card')!;
  const target = () => ({ op: 'select', binding: lifetime('b'), threadId: 'target' });
  const resolve = () => choices.resolve(owner, card, token, selectionId(token, lifetime('b'), 'target'));
  const now = Date.now();
  const restart = async () => {
    await choices.stop();
    choices = new ThreadSelectionCards(file, store);
    expect(await choices.initialize()).toBe(true);
  };
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'selection-cards-')));
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    vi.spyOn(Date, 'now').mockReturnValue(now);
    file = path.join(root, 'selection.json');
    store = new JsonStore(path.join(root, 'bindings.json'), 0);
    await store.initialize();
    bindings = new BindingManager(store);
    await bindings.bindUser(owner, 'a', 'Source name');
    await bindings.bindUser(owner, 'b', 'Target name');
    choices = new ThreadSelectionCards(file, store);
    expect(await choices.initialize()).toBe(true);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await choices.stop();
    await store.flush();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('restores only offered selections with an exact owner, card, token and binding', async () => {
    const offers = [target(), { op: 'select', binding: lifetime('b'), threadId: 'second' },
      { op: 'confirm-delete', binding: lifetime('b'), threadId: 'hidden' }, { op: 'new', binding: lifetime('a') }];
    const expires = now + CARD_THREAD_TTL_MS;
    await choices.remember(owner, card, token, expires, undefined, offers, () => true);
    const bytes = await fs.readFile(file, 'utf8');
    for (const text of ['Target name', 'Source name', 'hidden', 'confirm-delete']) expect(bytes).not.toContain(text);
    await restart();
    const op = selectionId(token, lifetime('b'), 'target');
    expect(resolve()).toMatchObject({ binding: { deviceId: 'b' }, threadId: 'target' });
    expect(choices.resolve('foreign', card, token, op)).toBeUndefined();
    expect(choices.resolve(owner, 'forwarded', token, op)).toBeUndefined();
    expect(choices.resolve(owner, card, 'other', op)).toBeUndefined();
    expect(choices.resolve(owner, card, token, selectionId(token, lifetime('b'), 'hidden'))).toBeUndefined();
    expect(choices.resolve(owner, card, token, selectionId(token, lifetime('a'), 'target'))).toBeUndefined();
    expect(choices.resolve(owner, card, token, 'second')).toBeUndefined();
    expect(choices.resolve(owner, card, token, '')).toBeUndefined();
    await bindings.unbindDevice(owner, 'b');
    await bindings.bindUser(owner, 'b', 'New device');
    expect(choices.resolve(owner, card, token, op)).toBeUndefined();
    expect(resolve()).toBeUndefined();
  });

  it.each(['route', 'source', 'target'])('revokes a restored reply selection on loss of its %s', async reason => {
    const entry = { openId: owner, deviceId: 'a', epoch: lifetime('a').epoch, threadId: 'reply', expiresAt: now + 7200000 };
    await store.setCardThread(card, entry);
    await choices.remember(owner, card, token, entry.expiresAt, lifetime('a'), [target()], () => true);
    await restart();
    expect(resolve()?.threadId).toBe('target');
    if (reason === 'route') await store.removeCardThread(card);
    else await bindings.invalidateDeviceCards(reason === 'source' ? 'a' : 'b');
    expect(resolve()).toBeUndefined();
  });

  it('never extends the original seven-day lifetime and prunes old entries after restart', async () => {
    const expires = now + CARD_THREAD_TTL_MS;
    await choices.remember(owner, card, token, expires, undefined, [target()], () => true);
    vi.mocked(Date.now).mockReturnValue(expires - 1);
    await choices.remember(owner, card, token, expires + 100, undefined, [target()], () => true);
    expect(resolve()?.threadId).toBe('target');
    vi.mocked(Date.now).mockReturnValue(expires);
    expect(resolve()).toBeUndefined();
    await restart();
    expect(JSON.parse(await fs.readFile(file, 'utf8')).cards).toEqual({});
  });

  it('does not retain hidden controls or accept a cancelled write', async () => {
    await choices.remember(owner, card, token, now + 5000, undefined, [target()], () => false);
    expect(resolve()).toBeUndefined();
    await choices.remember(owner, card, token, now + 5000, undefined, [target()], () => true);
    expect(resolve()?.threadId).toBe('target');
    await choices.remember(owner, card, token, now + 5000, undefined, [], () => true);
    expect(resolve()).toBeUndefined();
  });

  it('retains the newest records within the per-user bound', async () => {
    await choices.remember(owner, card, token, now + 5000, undefined, [target()], () => true);
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    const value = Object.values(data.cards)[0];
    for (let i = 0; i < MAX_DEVICE_CARD_THREADS; i++) data.cards[String(i).padStart(43, '0')] = value;
    await fs.writeFile(file, JSON.stringify(data));
    await restart();
    expect(resolve()).toBeUndefined();
    expect(Object.keys(JSON.parse(await fs.readFile(file, 'utf8')).cards)).toHaveLength(MAX_DEVICE_CARD_THREADS);
  });

  it('preserves invalid metadata and refuses to reconstruct any target', async () => {
    await choices.stop();
    await fs.writeFile(file, '{"version":1,"cards":{"broken":{}}}');
    choices = new ThreadSelectionCards(file, store);
    expect(await choices.initialize()).toBe(false);
    await choices.remember(owner, card, token, now + 5000, undefined, [target()], () => true);
    expect(resolve()).toBeUndefined();
    expect(await fs.readFile(file, 'utf8')).toBe('{"version":1,"cards":{"broken":{}}}');
  });
});

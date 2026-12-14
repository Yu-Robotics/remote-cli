import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsCards, sanitizeSettingsMenu } from '../src/feishu/SettingsCards';
import type { SettingsMenu } from '../src/types/Settings';
import { SettingsService } from '../../cli/src/settings/SettingsService';
import { CodexAppServerExecutor } from '../../cli/src/executor/CodexAppServerExecutor';
import { DirectoryGuard } from '../../cli/src/security/DirectoryGuard';
import fs from 'fs/promises';
import os from 'os';
import { homedir as nativeHomedir } from 'os';
import { syncBuiltinESMExports } from 'module';
import path from 'path';

const BACKENDS = [
  ['claude', 'Claude Code'], ['codex', 'Codex CLI'], ['opencode', 'OpenCode'], ['kimi', 'Kimi Code'],
  ['zcode', 'ZCode'], ['pi', 'Pi'], ['agy', 'AGY'], ['dsh', 'DSH'],
] as const;

function backendMenu(overrides: Partial<SettingsMenu> = {}): SettingsMenu {
  return {
    snapshotId: 'snap-backend', kind: 'backend', threadId: 'thread-1', threadName: 'default',
    coordinatorBackend: 'claude', targetBackend: 'claude',
    backends: BACKENDS.map(([value, label]) => ({ value, label, installed: value !== 'pi' && value !== 'zcode',
      ...((value === 'pi' || value === 'zcode') ? { reason: 'Executable is missing' } : {}) })),
    choices: [], effectiveSource: 'configured', supportsReset: false, followsGlobal: false,
    busy: false, expiresAt: Date.now() + 60_000, ...overrides,
  };
}

function modelMenu(overrides: Partial<SettingsMenu> = {}): SettingsMenu {
  return {
    snapshotId: 'snap-model', kind: 'model', threadId: 'thread-1', threadName: 'default',
    coordinatorBackend: 'claude', targetBackend: 'claude',
    backends: BACKENDS.map(([value, label]) => ({ value, label, installed: true })),
    choices: [
      { value: 'opus', label: 'Opus' },
      { value: 'sonnet', label: 'Sonnet **bold** <at id=all>x</at>' },
      { value: 'haiku', label: 'Haiku', disabled: true, reason: 'Not entitled' },
    ],
    configuredValue: 'opus', effectiveValue: 'opus', defaultValue: 'sonnet',
    effectiveSource: 'native', supportsReset: true, busy: false, expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

function delegationMenu(overrides: Partial<SettingsMenu> = {}): SettingsMenu {
  const base = backendMenu();
  return { ...base, kind: 'delegation', snapshotId: 'snap-delegation', configuredValue: 'on', effectiveValue: 'on',
    choices: [{ value: 'on', label: 'On' }, { value: 'off', label: 'Off' }],
    backends: base.backends.map(backend => ({ ...backend, worker: backend.installed, version: '1.0.0' })), ...overrides };
}

function directoryMenu(overrides: Partial<SettingsMenu> = {}): SettingsMenu {
  return { ...backendMenu(), kind: 'directory', snapshotId: 'directory-snapshot',
    directory: { currentPath: '/example/project', browsingPath: '/example', parent: 'parent-token', roots: 'roots-token',
      refresh: 'refresh-token', apply: 'apply-token', notice: 'Symbolic-link directories are not listed.' },
    choices: [{ value: 'child-token', label: 'project <at id=all>name</at> **literal**' }], ...overrides };
}

function taggedNodes(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  let count = (value as any).tag ? 1 : 0;
  for (const child of Object.values(value as Record<string, unknown>)) {
    if (Array.isArray(child)) for (const item of child) count += taggedNodes(item);
    else if (child && typeof child === 'object') count += taggedNodes(child);
  }
  return count;
}

function buttonsOf(elements: any[]): any[] {
  const found: any[] = [];
  const visit = (node: any) => {
    if (!node || typeof node !== 'object') return;
    if (node.tag === 'button') found.push(node);
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child === 'object') visit(child);
    }
  };
  elements.forEach(visit);
  return found;
}

describe('SettingsCards', () => {
  let cards: SettingsCards;
  let transport: any;
  const flush = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    vi.useFakeTimers();
    transport = {
      ownsDevice: vi.fn(async () => true),
      available: vi.fn(() => true),
      send: vi.fn(async () => true),
      update: vi.fn(async () => {}),
    };
    cards = new SettingsCards(transport);
  });
  afterEach(() => { cards.destroy(); vi.useRealTimers(); });

  function present(menu: SettingsMenu, cardId = 'card-1') {
    const prepared = cards.present({ openId: 'owner', deviceId: 'device', menu, requestMessageId: 'req-1' });
    expect(prepared).toBeDefined();
    prepared!.deliver([cardId]);
    return prepared!;
  }

  it.each(['epoch', 'route'] as const)('rejects a definitive result after %s ownership changes during validation', async reason => {
    let current = true; transport.captureOwnership = () => () => current;
    transport.notifyFallback = vi.fn(async () => 'receipt');
    const prepared = present(modelMenu());
    await cards.click('owner', 'card-1', clickPayload(prepared.elements, 'apply', 'sonnet'));
    await flush(); transport.update.mockClear();
    const request = transport.send.mock.calls.at(-1)[1];
    transport.ownsDevice.mockImplementationOnce(async () => { current = false; return reason === 'epoch'; });
    await cards.resolve('device', { ...request, type: 'settings_result', success: true });
    await flush();
    expect(transport.update).not.toHaveBeenCalled();
    expect(transport.notifyFallback).not.toHaveBeenCalled();
  });

  it('delivers unknown and later definitive outcomes separately when all card updates fail', async () => {
    transport.captureOwnership = () => () => true;
    transport.notifyFallback = vi.fn(async () => 'receipt');
    transport.update.mockRejectedValue(new Error('synthetic unavailable'));
    const prepared = present(modelMenu());
    await cards.click('owner', 'card-1', clickPayload(prepared.elements, 'apply', 'sonnet'));
    await vi.advanceTimersByTimeAsync(20_001);
    expect(transport.notifyFallback).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(transport.notifyFallback.mock.calls[0])).toContain('unknown');
    const request = transport.send.mock.calls.at(-1)[1];
    await cards.resolve('device', { ...request, type: 'settings_result', success: true }); await flush();
    expect(transport.notifyFallback).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(transport.notifyFallback.mock.calls[1])).toContain('confirmed');
  });

  it.each(['null', 'throw', 'success'] as const)('records only receipted fallback delivery (%s)', async outcome => {
    transport.captureOwnership = () => () => true;
    transport.notifyFallback = vi.fn(async () => { if (outcome === 'throw') throw new Error('unavailable'); return outcome === 'null' ? null : 'receipt'; });
    transport.update.mockRejectedValue(new Error('unavailable'));
    const prepared = present(modelMenu());
    await cards.click('owner', 'card-1', clickPayload(prepared.elements, 'apply', 'sonnet'));
    await vi.advanceTimersByTimeAsync(20_001);
    const state = [...(cards as any).menus.values()][0];
    expect(state.pending.delivered.has('unknown')).toBe(outcome === 'success');
    expect(state.pending.sending.size).toBe(0);
    await cards.click('owner', 'card-1', { id: state.id, rev: state.revision, op: 'retry' });
    await vi.advanceTimersByTimeAsync(20_001);
    expect(transport.notifyFallback).toHaveBeenCalledTimes(outcome === 'success' ? 1 : 2);
  });

  it.each(['updated', 'stale', 'superseded'] as const)('suppresses fallback for %s outcomes', async reason => {
    let current = true;
    transport.captureOwnership = () => () => current;
    transport.notifyFallback = vi.fn(async () => 'receipt');
    if (reason !== 'updated') transport.update.mockRejectedValue(new Error('unavailable'));
    const prepared = present(modelMenu());
    await cards.click('owner', 'card-1', clickPayload(prepared.elements, 'apply', 'sonnet'));
    if (reason === 'stale') current = false;
    if (reason === 'superseded') present(modelMenu({ snapshotId: 'newer' }), 'new-card');
    await vi.advanceTimersByTimeAsync(20_001);
    expect(transport.notifyFallback).not.toHaveBeenCalled();
  });

  it('labels the original device and makes all-thread scope device-local', async () => {
    transport.deviceLabel = (_owner: string, device: string) => `Source ${device}`;
    const prepared = present(backendMenu());
    const serialized = JSON.stringify(prepared.elements);
    expect(serialized).toContain('Device: Source device');
    await cards.click('owner', 'card-1', clickPayload(prepared.elements, 'draft_scope', 'all'));
    expect(JSON.stringify(transport.update.mock.calls)).toContain('all threads on this device');
    expect(transport.send).not.toHaveBeenCalled();
  });

  function clickPayload(elements: any[], op: string, value?: string) {
    const button = buttonsOf(elements).find(candidate => {
      const behavior = candidate.behaviors?.[0]?.value;
      return behavior?.op === op && (value === undefined || behavior?.value === value) && !candidate.disabled;
    });
    expect(button, `enabled ${op} button${value ? ` (${value})` : ''}`).toBeDefined();
    return button!.behaviors[0].value;
  }

  it('renders and sends speed separately from model IDs only after speed negotiation', async () => {
    const menu = modelMenu({ targetBackend: 'codex', speed: { choices: [
      { value: 'default', label: 'Standard' }, { value: 'priority', label: 'Native Fast', description: 'Native description' }], configuredValue: 'priority' } });
    expect(sanitizeSettingsMenu(menu)?.speed).toBeUndefined();
    const legacy = present(menu);
    expect(JSON.stringify(legacy.elements)).not.toContain('**3 · Speed**');
    transport.speedAvailable = vi.fn(() => true);
    const current = present({ ...menu, snapshotId: 'speed-snapshot' }, 'speed-card');
    expect(JSON.stringify(current.elements)).toContain('**3 · Speed**');
    expect(JSON.stringify(current.elements)).toContain('Native description');
    expect(taggedNodes({ body: { elements: current.elements } })).toBeLessThanOrEqual(90);
    await cards.click('owner', 'speed-card', clickPayload(current.elements, 'speed_apply', 'priority'));
    expect(transport.send).toHaveBeenLastCalledWith('device', expect.objectContaining({ operation: 'apply', setting: 'speed', value: 'priority' }));
    const request = transport.send.mock.calls.at(-1)[1];
    await cards.resolve('device', { ...request, type: 'settings_result', success: true,
      menu: { ...menu, snapshotId: 'speed-confirmed', speed: { ...menu.speed!, configuredValue: 'priority' } } });
    await flush();
    const refreshed = transport.update.mock.calls.at(-1)[1];
    expect(JSON.stringify(refreshed)).toContain('**3 · Speed**');
    expect(buttonsOf(refreshed).find(button => button.behaviors[0].value.op === 'speed_apply' && button.behaviors[0].value.value === 'priority')?.type).toBe('primary');
  });

  it('sends Follow native config as a distinct reset and rejects unnegotiated or busy speed callbacks', async () => {
    transport.speedAvailable = vi.fn(() => true);
    const menu = modelMenu({ speed: { choices: [{ value: 'priority', label: 'Fast' }] } });
    const prepared = present(menu);
    await cards.click('owner', 'card-1', clickPayload(prepared.elements, 'speed_reset'));
    expect(transport.send).toHaveBeenLastCalledWith('device', expect.objectContaining({ setting: 'speed', operation: 'reset' }));
    expect(transport.send.mock.calls.at(-1)[1]).not.toHaveProperty('value');
    const next = present({ ...menu, snapshotId: 'speed-busy', busy: true }, 'busy-card');
    expect(buttonsOf(next.elements).filter(button => /^speed_/.test(button.behaviors[0].value.op)).every(button => button.disabled)).toBe(true);
    const ready = present({ ...menu, snapshotId: 'speed-disconnected' }, 'lost-card');
    transport.speedAvailable.mockReturnValue(false);
    await expect(cards.click('owner', 'lost-card', clickPayload(ready.elements, 'speed_apply', 'priority'))).rejects.toThrow('not available');
  });

  it('retains a recovery-only Speed section when a saved tier disappears and sends only a distinct reset', async () => {
    transport.speedAvailable = vi.fn(() => true);
    const menu = modelMenu({ targetBackend: 'codex', speed: { choices: [], configuredValue: 'priority' } });
    expect(sanitizeSettingsMenu(menu, true)?.speed).toEqual({ choices: [], configuredValue: 'priority' });
    expect(sanitizeSettingsMenu(menu)?.speed).toBeUndefined();
    const prepared = present(menu);
    const raw = JSON.stringify(prepared.elements);
    expect(raw).toContain('**3 · Speed**');
    expect(raw).toContain('Native speed choices are unavailable');
    expect(buttonsOf(prepared.elements).filter(button => button.behaviors[0].value.op === 'speed_apply')).toEqual([]);
    expect(taggedNodes({ body: { elements: prepared.elements } })).toBeLessThanOrEqual(90);
    await cards.click('owner', 'card-1', clickPayload(prepared.elements, 'speed_reset'));
    const request = transport.send.mock.calls.at(-1)[1];
    expect(request).toMatchObject({ operation: 'reset', setting: 'speed' });
    expect(request).not.toHaveProperty('value');
    await cards.resolve('device', { ...request, type: 'settings_result', success: true,
      menu: { ...menu, snapshotId: 'after-recovery', speed: { choices: [] } } });
    await flush();
    const refreshed = transport.update.mock.calls.at(-1)[1];
    expect(buttonsOf(refreshed).find(button => button.behaviors[0].value.op === 'speed_reset')?.type).toBe('primary');
    expect(JSON.stringify(refreshed)).toContain('**3 · Speed**');
  });

  it('recovers a disappeared tier through the actual CLI service and Codex adapter without resuming during the callback', async () => {
    const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'router-speed-recovery-')));
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    syncBuiltinESMExports();
    // Fail before constructing an executor if native home lookup is not isolated.
    if (nativeHomedir() !== home) {
      homedir.mockRestore();
      syncBuiltinESMExports();
      vi.unstubAllEnvs();
      await fs.rm(home, { recursive: true, force: true });
      throw new Error('Native home isolation failed for the speed recovery fixture.');
    }
    let emit: ((message: any) => void) | undefined;
    const request = vi.fn(async (method: string, params: any): Promise<any> => {
      if (method === 'model/list') return { data: [{ id: 'native-model', displayName: 'Native', isDefault: true, serviceTiers: [] }], nextCursor: null };
      if (method === 'config/read') return { config: { model: 'native-model', service_tier: 'priority', features: { fast_mode: false } } };
      if (method === 'thread/resume') return { thread: { id: params.threadId } };
      if (method === 'turn/start') return { turn: { id: 'native-turn' } };
      return {};
    });
    const directory = path.join(home, '.remote-cli', 'codex-sessions');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'recovery-thread.json'), JSON.stringify({ id: 'native-thread' }));
    const adapter = new CodexAppServerExecutor(new DirectoryGuard([home]), {
      threadId: 'recovery-thread', initialWorkingDirectory: home, speed: 'priority', model: 'native-model',
      clientFactory: () => ({ start: async () => {}, stop: async () => {}, isRunning: () => true, setWorkingDirectory: () => {},
        onMessage: handler => { emit = handler; return () => {}; }, request, respond: () => {}, respondError: () => {} }),
    });
    let revision = 'before', configured: string | null = 'priority';
    const service = new SettingsService({
      state: () => ({ threadId: 'thread-1', threadName: 'default', coordinatorBackend: 'codex', followsGlobal: true,
        revision, configuredModels: { codex: 'native-model' }, configuredEfforts: {}, delegationEnabled: false }),
      backends: async () => modelMenu().backends, busy: () => false, threads: () => ['thread-1'], exclusive: (_target, body) => body(),
      backend: async () => ({ success: false }), delegation: async () => ({ success: false }), delegationSupported: () => false,
      speedSettingsSupported: () => true,
      catalog: async () => ({ choices: [{ value: 'native-model', label: 'Native' }], effectiveSource: 'configured', supportsReset: true,
        speed: { choices: (await adapter.listSpeeds())!.choices.map(choice => ({ value: choice.value, label: choice.displayName })), configuredValue: configured ?? undefined } }),
      preference: async (_thread, _backend, kind, value) => {
        expect(kind).toBe('speed');
        const result = await adapter.setSpeed(value);
        if (result.success) { configured = null; revision = 'after'; }
        return result;
      },
    });
    try {
      expect(adapter.getSessionId()).toBe('native-thread');
      expect((await adapter.execute('obsolete tier', {})).success).toBe(false);
      transport.speedAvailable = vi.fn(() => true);
      transport.send.mockImplementation(async (device: string, message: any) => { await cards.resolve(device, await service.action(message)); return true; });
      const prepared = present(await service.open('model', 'thread-1', 'owner'));
      await cards.click('owner', 'card-1', clickPayload(prepared.elements, 'speed_reset'));
      expect(configured).toBeNull();
      expect(request.mock.calls.some(([method]) => method === 'thread/resume' || method === 'turn/start')).toBe(false);
      const turn = adapter.execute('safe resume', {});
      for (let tick = 0; tick < 100; tick++) await Promise.resolve();
      expect(request.mock.calls.find(([method]) => method === 'thread/resume')?.[1]).toMatchObject({ threadId: 'native-thread', serviceTier: null });
      expect(request.mock.calls.find(([method]) => method === 'turn/start')?.[1].serviceTier).toBeNull();
      emit!({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'native-turn', status: 'completed' } } });
      expect((await turn).success).toBe(true);
    } finally {
      service.destroy();
      await adapter.destroy();
      homedir.mockRestore();
      syncBuiltinESMExports();
      vi.unstubAllEnvs();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('keeps every native speed reachable through bounded pages with model pagination', async () => {
    transport.speedAvailable = vi.fn(() => true);
    const choices = Array.from({ length: 33 }, (_, index) => ({ value: `tier-${index}`, label: `Native speed ${index}`, description: 'Native description' }));
    const prepared = present(modelMenu({ choices: Array.from({ length: 80 }, (_, index) => ({ value: `model-${index}`, label: `Model ${index}` })), speed: { choices } }));
    let elements = prepared.elements;
    const seen = new Set<string>();
    for (let page = 0; page < 17; page++) {
      expect(taggedNodes({ body: { elements } })).toBeLessThanOrEqual(90);
      expect(Buffer.byteLength(JSON.stringify(elements))).toBeLessThanOrEqual(16 * 1024);
      for (const button of buttonsOf(elements)) if (button.behaviors[0].value.op === 'speed_apply') seen.add(button.behaviors[0].value.value);
      await cards.click('owner', 'card-1', clickPayload(elements, 'speed_page'));
      await flush();
      elements = transport.update.mock.calls.at(-1)[1];
    }
    expect([...seen]).toEqual(choices.map(choice => choice.value));
  });

  it('separates directory navigation from Apply and uses only opaque callback values', async () => {
    const { elements } = present(directoryMenu());
    expect(JSON.stringify(elements)).toContain('**1 · Browse directories**');
    expect(JSON.stringify(elements)).toContain('**2 · Apply to this thread**');
    expect(JSON.stringify(elements)).toContain('clears conversation bindings');
    expect(buttonsOf(elements).map(button => button.text.content)).toEqual(expect.arrayContaining(['Use this directory', 'Browse roots']));
    const payload = clickPayload(elements, 'view', 'child-token');
    expect(JSON.stringify(payload)).not.toContain('/example');
    await cards.click('owner', 'card-1', payload);
    const message = transport.send.mock.calls.at(-1)[1];
    expect(message).toMatchObject({ operation: 'view', value: 'child-token' });
    await cards.resolve('device', { ...message, type: 'settings_result', success: true,
      menu: directoryMenu({ snapshotId: 'directory-child' }) });
    await flush();
    const body = transport.update.mock.calls.at(-1)[1];
    await cards.click('owner', 'card-1', clickPayload(body, 'apply', 'apply-token'));
    expect(transport.send.mock.calls.at(-1)[1]).toMatchObject({ operation: 'apply', value: 'apply-token' });
  });

  it('closes a directory card locally without contacting the CLI', async () => {
    const { elements } = present(directoryMenu());
    await cards.click('owner', 'card-1', clickPayload(elements, 'cancel'));
    await flush();
    expect(transport.send).not.toHaveBeenCalled();
    expect(JSON.stringify(transport.update.mock.calls.at(-1)[1])).toContain('No directory was changed');
  });

  it('disables Apply but still allows browsing while busy or showing the root chooser', async () => {
    const { elements } = present(directoryMenu({ busy: true }));
    expect(buttonsOf(elements).find(button => button.text.content === 'Use this directory')?.disabled).toBe(true);
    await cards.click('owner', 'card-1', clickPayload(elements, 'view', 'refresh-token'));
    expect(transport.send.mock.calls.at(-1)[1].operation).toBe('view');
    const roots = directoryMenu();
    delete roots.directory!.apply;
    const other = present(roots, 'card-2');
    expect(buttonsOf(other.elements).find(button => button.text.content === 'Use this directory')?.disabled).toBe(true);
  });

  it('requires directory capability, matching owner and unaltered directory tokens', async () => {
    const { elements } = present(directoryMenu());
    const payload = clickPayload(elements, 'view', 'child-token');
    await expect(cards.click('other', 'card-1', payload)).rejects.toThrow('another user');
    await expect(cards.click('owner', 'card-1', { ...payload, value: '/forged/path' })).rejects.toThrow();
    transport.available.mockReturnValue(false);
    expect(cards.present({ openId: 'owner', deviceId: 'device', menu: directoryMenu(), requestMessageId: 'req' })).toBeUndefined();
    await expect(cards.click('owner', 'card-1', payload)).rejects.toThrow('offline');
    expect(sanitizeSettingsMenu({ ...directoryMenu(), snapshotId: 'native-settings' })).toBeUndefined();
    expect(sanitizeSettingsMenu({ ...directoryMenu(), directory: {} })).toBeUndefined();
  });

  it('packs large directory lists within the same card budget and escapes path labels', async () => {
    const menu = directoryMenu({ choices: Array.from({ length: 128 }, (_, index) => ({ value: `directory-${index}`, label: `folder-${index}` })) });
    menu.directory!.browsingPath = '/example/<at id=all>unsafe</at> **literal**';
    const { elements } = present(menu);
    expect(taggedNodes({ schema: '2.0', body: { elements } })).toBeLessThanOrEqual(90);
    expect(Buffer.byteLength(JSON.stringify(elements))).toBeLessThan(16 * 1024);
    expect(JSON.stringify(elements)).not.toContain('<at id=all>');
    expect(buttonsOf(elements).some(button => button.text.content === 'Next')).toBe(true);
    await cards.click('owner', 'card-1', clickPayload(elements, 'page', '1'));
    expect(transport.send).not.toHaveBeenCalled();
  });

  it('separates delegation controls and availability and changes selection only after ACK', async () => {
    const { elements } = present(delegationMenu());
    const buttons = buttonsOf(elements);
    expect(buttons.filter(button => button.behaviors[0].value.op === 'apply').map(button => button.text.content)).toEqual(['✓ On', 'Off']);
    expect(buttons.find(button => button.text.content === '✓ On')!.type).toBe('primary');
    expect(JSON.stringify(elements)).toContain('**1 · Delegation**');
    expect(JSON.stringify(elements)).toContain('**2 · Backend availability**');
    expect(JSON.stringify(elements)).toContain('Current thread only');
    expect(buttons.some(button => /draft_|reset/.test(button.behaviors[0].value.op) || button.text.content === 'Confirm')).toBe(false);
    await cards.click('owner', 'card-1', clickPayload(elements, 'apply', 'off'));
    await flush();
    const request = transport.send.mock.calls.at(-1)[1];
    expect(request).toMatchObject({ operation: 'apply', value: 'off', threadId: 'thread-1' });
    expect(request).not.toHaveProperty('scope');
    expect(request).not.toHaveProperty('targetBackend');
    let patched = transport.update.mock.calls.at(-1)[1];
    expect(buttonsOf(patched).find(button => button.text.content === '✓ On')!.type).toBe('primary');
    expect(buttonsOf(patched).every(button => button.disabled)).toBe(true);
    await cards.resolve('device', { type: 'settings_result', messageId: request.messageId, openId: 'owner', threadId: 'thread-1',
      snapshotId: 'snap-delegation', success: true, menu: delegationMenu({ snapshotId: 'fresh', configuredValue: 'off', effectiveValue: 'off' }), timestamp: Date.now() });
    await flush();
    const [, body, header] = transport.update.mock.calls.at(-1);
    patched = body;
    expect(buttonsOf(patched).find(button => button.text.content === '✓ Off')!.type).toBe('primary');
    expect(header.title.content).toBe('🤝 Agent delegation');
    expect(taggedNodes({ schema: '2.0', header, body: { elements: body } })).toBeLessThanOrEqual(90);
    expect(Buffer.byteLength(JSON.stringify({ schema: '2.0', header, body: { elements: body } }))).toBeLessThanOrEqual(16 * 1024);
  });

  it('retains the confirmed delegation selection on failure and retries unknown outcomes with the same request', async () => {
    const { elements } = present(delegationMenu());
    await cards.click('owner', 'card-1', clickPayload(elements, 'apply', 'off'));
    const request = transport.send.mock.calls.at(-1)[1];
    await cards.resolve('device', { ...request, type: 'settings_result', success: false, error: 'Synthetic failure' });
    await flush();
    let patched = transport.update.mock.calls.at(-1)[1];
    expect(buttonsOf(patched).find(button => button.text.content === '✓ On')!.type).toBe('primary');
    await cards.click('owner', 'card-1', clickPayload(patched, 'apply', 'off'));
    const pending = transport.send.mock.calls.at(-1)[1];
    await vi.advanceTimersByTimeAsync(20_001);
    await flush();
    patched = transport.update.mock.calls.at(-1)[1];
    expect(JSON.stringify(patched)).toContain('may or may not have been applied');
    await cards.click('owner', 'card-1', clickPayload(patched, 'retry'));
    expect(transport.send.mock.calls.at(-1)[1]).toEqual(pending);
  });

  describe('failures that invalidate the CLI snapshot', () => {
    async function failWith(menu: SettingsMenu, fields: Record<string, unknown>) {
      const { elements } = present(menu);
      await cards.click('owner', 'card-1', clickPayload(elements, 'apply', menu.kind === 'delegation' ? 'off' : 'sonnet'));
      const request = transport.send.mock.calls.at(-1)[1];
      await cards.resolve('device', { ...request, type: 'settings_result', success: false, ...fields });
      await flush();
      return { request, patched: transport.update.mock.calls.at(-1)[1] };
    }

    it('adopts the fresh menu from the CLI so every control targets the live snapshot', async () => {
      const { request, patched } = await failWith(modelMenu(), { invalidated: true, error: 'AGY is busy or restarting. Retry when it is idle.',
        menu: modelMenu({ snapshotId: 'snap-fresh', configuredValue: 'opus' }) });
      expect(JSON.stringify(patched)).toContain('AGY is busy or restarting');
      expect(buttonsOf(patched).filter(button => button.behaviors[0].value.op === 'apply' && !button.disabled)).not.toHaveLength(0);
      await cards.click('owner', 'card-1', clickPayload(patched, 'apply', 'opus'));
      expect(transport.send.mock.calls.at(-1)[1]).toMatchObject({ snapshotId: 'snap-fresh', operation: 'apply', value: 'opus' });
      expect(transport.send.mock.calls.at(-1)[1].snapshotId).not.toBe(request.snapshotId);
    });

    it('retires the card without controls when the CLI offers no usable replacement', async () => {
      for (const extra of [{}, { menu: { kind: 'model' } }, { menu: modelMenu({ kind: 'effort', snapshotId: 'other-kind' }) },
        { menu: modelMenu({ threadId: 'thread-2', snapshotId: 'other-thread' }) }]) {
        transport.update.mockClear();
        const { patched } = await failWith(modelMenu(), { invalidated: true, error: 'Synthetic rejection.', ...extra });
        expect(buttonsOf(patched)).toHaveLength(0);
        const text = JSON.stringify(patched);
        expect(text).toContain('Synthetic rejection.');
        expect(text).toContain('Open a new settings card.');
        await expect(cards.click('owner', 'card-1', { id: 'stale' })).rejects.toThrow();
        cards.destroy();
        cards = new SettingsCards(transport);
      }
    });

    it('keeps the retirement guidance when a long reason is bounded', async () => {
      const { patched } = await failWith(delegationMenu(), { invalidated: true, error: 'x'.repeat(2_000) });
      expect(buttonsOf(patched)).toHaveLength(0);
      expect(JSON.stringify(patched)).toContain('Open a new settings card.');
      expect(JSON.stringify(patched).length).toBeLessThan(1_000);
    });

    it('stays interactive for ordinary rejections and ignores a menu that is not flagged as invalidating', async () => {
      const { patched } = await failWith(modelMenu(), { error: 'Synthetic rejection.', menu: modelMenu({ snapshotId: 'ignored' }) });
      expect(JSON.stringify(patched)).toContain('Synthetic rejection.');
      await cards.click('owner', 'card-1', clickPayload(patched, 'apply', 'opus'));
      expect(transport.send.mock.calls.at(-1)[1].snapshotId).toBe('snap-model');
    });

    it('shows a precise AGY reason and a working card through the actual CLI settings service', async () => {
      let revision = 'before';
      const preference = vi.fn(async () => { revision = 'after'; throw new Error('AGY is busy or destroyed.'); });
      const service = new SettingsService({
        state: () => ({ threadId: 'thread-1', threadName: 'default', coordinatorBackend: 'agy', followsGlobal: true,
          revision, configuredModels: {}, configuredEfforts: {}, delegationEnabled: true }),
        backends: async () => modelMenu().backends,
        catalog: async () => ({ choices: modelMenu().choices, effectiveSource: 'configured', supportsReset: true }),
        busy: () => false, threads: () => ['thread-1'], exclusive: (_target, body) => body(),
        backend: async () => ({ success: true }), preference,
        delegationSupported: () => true, delegation: async () => ({ success: true }),
      });
      transport.send.mockImplementation(async (_device: string, request: any) => {
        await cards.resolve('device', await service.action(request));
        return true;
      });
      const { elements } = present(await service.open('model', 'thread-1', 'owner'));
      await cards.click('owner', 'card-1', clickPayload(elements, 'apply', 'sonnet'));
      await flush();
      const patched = transport.update.mock.calls.at(-1)[1];
      const text = JSON.stringify(patched);
      expect(text).toContain('AGY is busy or restarting. Retry when it is idle.');
      // The failed attempt invalidated the CLI snapshot, yet the displayed controls still work.
      preference.mockImplementationOnce(async () => ({ success: true }) as never);
      await cards.click('owner', 'card-1', clickPayload(patched, 'apply', 'sonnet'));
      await flush();
      expect(preference).toHaveBeenCalledTimes(2);
      expect(transport.send.mock.calls.at(-1)[1].snapshotId).not.toBe(transport.send.mock.calls[0][1].snapshotId);
      service.destroy();
    });
  });

  it('allows delegation refresh while busy without backend targeting and rejects unnegotiated cards', async () => {
    const { elements } = present(delegationMenu({ busy: true }));
    const buttons = buttonsOf(elements);
    expect(buttons.filter(button => button.behaviors[0].value.op === 'apply').every(button => button.disabled)).toBe(true);
    await expect(cards.click('owner', 'card-1', { ...buttons[0].behaviors[0].value, value: 'off' })).rejects.toThrow();
    await cards.click('owner', 'card-1', clickPayload(elements, 'view'));
    expect(transport.send.mock.calls.at(-1)[1]).toMatchObject({ operation: 'view' });
    expect(transport.send.mock.calls.at(-1)[1]).not.toHaveProperty('targetBackend');
    transport.available.mockReturnValue(false);
    expect(cards.present({ openId: 'owner', deviceId: 'device', menu: delegationMenu(), requestMessageId: 'later' })).toBeUndefined();
    expect(transport.available).toHaveBeenCalledWith('device', 'delegation');
  });

  it('renders bounded worker policy details literally and never guesses missing availability', () => {
    const { elements } = present(delegationMenu({ coordinatorBackend: 'zcode', targetBackend: 'zcode', backends: [
      { value: 'zcode', label: 'ZCode', installed: true, worker: false, reason: 'Sandbox <at id=all>blocked</at>' },
      { value: 'opencode', label: 'OpenCode', installed: true, worker: false, reason: 'Sandbox is enabled' },
      { value: 'pi', label: 'Pi', installed: false, reason: 'Executable is missing' },
      { value: 'codex', label: 'Codex', installed: true },
    ] }));
    const output = JSON.stringify(elements);
    expect(output).toContain("<text_tag color='blue'>Coordinator</text_tag> **ZCode**");
    expect(output).toContain("<text_tag color='orange'>Blocked</text_tag> **OpenCode**");
    expect(output).toContain("<text_tag color='red'>Unavailable</text_tag> **Pi**");
    expect(output).toContain("<text_tag color='neutral'>Availability unknown</text_tag> **Codex**");
    expect(output).toContain('&lt;at id=all&gt;');
    expect(output).not.toContain('<at id=all>');
    expect(output).toContain('Off restores the normal MCP configuration');
    expect(sanitizeSettingsMenu(delegationMenu({ configuredValue: undefined }))).toBeUndefined();
    expect(sanitizeSettingsMenu(delegationMenu({ targetBackend: 'codex' }))).toBeUndefined();
    expect(sanitizeSettingsMenu(delegationMenu({ supportsReset: true }))!.supportsReset).toBe(false);
  });

  it('restores colored delegation badges without adding controls or card elements', async () => {
    const { elements } = present(delegationMenu({ backends: [
      { value: 'claude', label: 'Claude Code', installed: true, worker: true, version: '1.0.0' },
      { value: 'codex', label: 'Codex CLI', installed: true, worker: true, version: '1.0.0' },
      { value: 'opencode', label: 'OpenCode', installed: true, worker: false, reason: 'Sandbox is enabled' },
      { value: 'kimi', label: 'Kimi Code', installed: false, worker: true, reason: 'Executable is missing' },
      { value: 'zcode', label: 'ZCode', installed: false, worker: false, reason: 'Executable is missing' },
      { value: 'pi', label: 'Pi', installed: true },
      { value: 'agy', label: 'AGY <text_tag color=red>fake</text_tag>', installed: true, worker: true,
        version: '<at id=all>fake</at>' },
      { value: 'dsh', label: 'DSH', installed: true, worker: false, reason: '<text_tag color=green>fake</text_tag>' },
    ] }));
    const rows = elements.filter(element => element.tag === 'markdown' && element.content.startsWith('<text_tag'));
    expect(rows).toHaveLength(8);
    expect(rows.map(row => row.content.match(/^<text_tag color='([^']+)'>([^<]+)<\/text_tag>/)?.slice(1))).toEqual([
      ['blue', 'Coordinator + Worker'], ['green', 'Installed'], ['orange', 'Blocked'], ['red', 'Unavailable'],
      ['red', 'Unavailable'], ['neutral', 'Availability unknown'], ['green', 'Installed'], ['orange', 'Blocked'],
    ]);
    expect(rows.every(row => (row.content.match(/<text_tag/g) ?? []).length === 1)).toBe(true);
    expect(rows[6].content).toContain('&lt;text\\_tag color=red&gt;fake&lt;/text\\_tag&gt;');
    expect(rows[6].content).toContain('&lt;at id=all&gt;fake&lt;/at&gt;');
    expect(rows[7].content).toContain('&lt;text\\_tag color=green&gt;fake&lt;/text\\_tag&gt;');
    expect(buttonsOf(elements).map(button => button.text.content)).toEqual(['✓ On', 'Off', 'Refresh']);
    expect(rows.every(row => taggedNodes(row) === 1)).toBe(true);
    await cards.click('owner', 'card-1', clickPayload(elements, 'view'));
    await flush();
    const [, body, header] = transport.update.mock.calls.at(-1);
    expect(header.title.content).toBe('🤝 Agent delegation');
    const payload = { schema: '2.0', header, body: { elements: body } };
    expect(taggedNodes(payload)).toBeLessThanOrEqual(90);
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(16 * 1024);
  });

  it.each([
    { installed: true, worker: false },
    { installed: true, worker: undefined },
    { installed: false, worker: true },
  ])('does not advertise coordinator worker eligibility without confirmed installation and policy: %j', backend => {
    const { elements } = present(delegationMenu({ backends: [
      { value: 'claude', label: 'Claude Code', ...backend, reason: 'Worker eligibility is not confirmed' },
    ] }));
    const output = JSON.stringify(elements);
    expect(output).toContain("<text_tag color='blue'>Coordinator</text_tag> **Claude Code**");
    expect(output).not.toContain('Coordinator + Worker');
    expect(output).toContain('Worker eligibility is not confirmed');
  });

  it('renders immediate backend choices above scope, with unavailable entries disabled and no Confirm', () => {
    const { elements } = present(backendMenu());
    expect(taggedNodes(elements)).toBeLessThanOrEqual(90);
    expect(Buffer.byteLength(JSON.stringify(elements))).toBeLessThanOrEqual(16 * 1024);
    const buttons = buttonsOf(elements);
    const backendButtons = buttons.filter(button => button.behaviors[0].value.op === 'apply');
    expect(backendButtons).toHaveLength(8);
    const pi = backendButtons.find(button => button.behaviors[0].value.value === 'pi')!;
    expect(pi.disabled).toBe(true);
    const json = JSON.stringify(elements);
    expect(json).toContain('Executable is missing');
    // Applied backend and the next click's default scope are independent.
    expect(backendButtons.find(button => button.behaviors[0].value.value === 'claude')!.type).toBe('primary');
    const scopeButtons = buttons.filter(button => button.behaviors[0].value.op === 'draft_scope');
    expect(scopeButtons.find(button => button.behaviors[0].value.value === 'thread')!.type).toBe('primary');
    expect(scopeButtons.find(button => button.behaviors[0].value.value === 'thread')!.text.content).toContain('✓');
    expect(buttons.some(button => button.text.content === 'Confirm')).toBe(false);
    expect(buttons.some(button => button.behaviors[0].value.op === 'follow_global')).toBe(true);
    // Fallback of the warning about global scope only after opting in.
    expect(json).not.toContain('clears per-thread');
  });

  it('keeps scope local and applies the clicked backend immediately to all threads', async () => {
    const { elements } = present(backendMenu());
    let toast = await cards.click('owner', 'card-1', clickPayload(elements, 'draft_scope', 'all'));
    expect(toast).toContain('all threads');
    expect(transport.send).not.toHaveBeenCalled();
    await flush();
    // The re-rendered card shows the global-scope warning and new revision.
    const patched = transport.update.mock.calls.at(-1);
    expect(patched[0]).toBe('card-1');
    expect(JSON.stringify(patched[1])).toContain('clears per-thread backend overrides');
    toast = await cards.click('owner', 'card-1', clickPayload(patched[1], 'apply', 'codex'));
    expect(toast).toContain('Applying');
    expect(transport.send).toHaveBeenCalledTimes(1);
    const action = transport.send.mock.calls[0][1];
    expect(action).toMatchObject({ type: 'settings_action', openId: 'owner', threadId: 'thread-1',
      snapshotId: 'snap-backend', operation: 'apply', value: 'codex', scope: 'all' });
    expect(typeof action.messageId).toBe('string');
  });

  it('retains the selected scope across rejection and successful backend acknowledgement', async () => {
    const { elements } = present(backendMenu());
    await cards.click('owner', 'card-1', clickPayload(elements, 'draft_scope', 'all'));
    await flush();
    await cards.click('owner', 'card-1', clickPayload(transport.update.mock.calls.at(-1)[1], 'apply', 'codex'));
    const failed = transport.send.mock.calls[0][1];
    await cards.resolve('device', { ...failed, type: 'settings_result', success: false, error: 'Another thread is busy' });
    await flush();
    const rejected = transport.update.mock.calls.at(-1)[1];
    expect(JSON.stringify(rejected)).toContain('✓ Claude Code (current)');
    expect(JSON.stringify(rejected)).toContain('Another thread is busy');
    expect(clickPayload(rejected, 'draft_scope', 'all')).toBeDefined();
    await cards.click('owner', 'card-1', clickPayload(rejected, 'apply', 'agy'));
    const applied = transport.send.mock.calls[1][1];
    expect(applied).toMatchObject({ value: 'agy', scope: 'all' });
    await cards.resolve('device', { ...applied, type: 'settings_result', success: true,
      menu: backendMenu({ snapshotId: 'next', coordinatorBackend: 'agy', targetBackend: 'agy' }) });
    await flush();
    const fresh = transport.update.mock.calls.at(-1)[1];
    expect(buttonsOf(fresh).find(button => button.behaviors[0].value.value === 'all')!.type).toBe('primary');
    await cards.click('owner', 'card-1', clickPayload(fresh, 'apply', 'codex'));
    expect(transport.send.mock.calls[2][1]).toMatchObject({ snapshotId: 'next', value: 'codex', scope: 'all' });
    const reopened = present(backendMenu({ snapshotId: 'reopened' }), 'card-2');
    expect(buttonsOf(reopened.elements).find(button => button.behaviors[0].value.value === 'thread')!.type).toBe('primary');
  });

  it('rejects stale backend clicks after a scope change rather than applying an unexpected scope', async () => {
    const { elements } = present(backendMenu());
    const old = clickPayload(elements, 'apply', 'codex');
    await cards.click('owner', 'card-1', clickPayload(elements, 'draft_scope', 'all'));
    await expect(cards.click('owner', 'card-1', old)).rejects.toThrow('outdated');
    expect(transport.send).not.toHaveBeenCalled();
  });

  it('rejects unavailable and obsolete backend actions, and blocks busy or offline immediate switches', async () => {
    const { elements } = present(backendMenu());
    const payload = clickPayload(elements, 'apply', 'codex');
    for (const action of [{ ...payload, value: 'pi' }, { ...payload, value: 'invented' },
      { ...payload, value: undefined }, { ...payload, op: 'draft_backend' }, { ...payload, op: 'draft_follow_global' }]) {
      await expect(cards.click('owner', 'card-1', action)).rejects.toThrow('not available');
    }
    transport.available.mockReturnValue(false);
    await expect(cards.click('owner', 'card-1', payload)).rejects.toThrow('offline');
    transport.available.mockReturnValue(true);
    const busy = present(backendMenu({ snapshotId: 'busy', busy: true }), 'card-2');
    const blocked = buttonsOf(busy.elements).find(button => button.behaviors[0].value.op === 'apply')!;
    expect(blocked.disabled).toBe(true);
    await expect(cards.click('owner', 'card-2', blocked.behaviors[0].value)).rejects.toThrow('not available');
    expect(transport.send).not.toHaveBeenCalled();
  });

  it('deduplicates an immediate all-thread backend switch through the actual CLI settings service', async () => {
    let revision = 'before';
    let current: SettingsMenu['coordinatorBackend'] = 'claude';
    let acknowledge = false;
    const backend = vi.fn(async (_thread: string, target: SettingsMenu['coordinatorBackend']) => {
      current = target; revision = 'after'; return { success: true };
    });
    const service = new SettingsService({
      state: () => ({ threadId: 'thread-1', threadName: 'default', coordinatorBackend: current, followsGlobal: true,
        revision, configuredModels: {}, configuredEfforts: {}, delegationEnabled: true }),
      backends: async () => backendMenu().backends,
      catalog: async () => ({ choices: [], effectiveSource: 'unknown', supportsReset: false }),
      busy: () => false, threads: () => ['thread-1', 'thread-2'], exclusive: (_target, body) => body(),
      backend, preference: async () => ({ success: true }),
      delegationSupported: () => true, delegation: async () => ({ success: true }),
    });
    try {
      transport.send.mockImplementation(async (_device: string, request: any) => {
        const result = await service.action(request);
        if (acknowledge) await cards.resolve('device', result);
        return true;
      });
      const { elements } = present(await service.open('backend', 'thread-1', 'owner'));
      await cards.click('owner', 'card-1', clickPayload(elements, 'draft_scope', 'all'));
      await flush();
      expect(backend).not.toHaveBeenCalled();
      await cards.click('owner', 'card-1', clickPayload(transport.update.mock.calls.at(-1)[1], 'apply', 'codex'));
      expect(backend).toHaveBeenCalledTimes(1);
      expect(backend).toHaveBeenCalledWith('thread-1', 'codex', 'all', false);
      const original = transport.send.mock.calls[0][1];
      await vi.advanceTimersByTimeAsync(20_000);
      acknowledge = true;
      await cards.click('owner', 'card-1', clickPayload(transport.update.mock.calls.at(-1)[1], 'retry'));
      await flush();
      expect(backend).toHaveBeenCalledTimes(1);
      expect(transport.send.mock.calls[1][1]).toEqual(original);
      const fresh = transport.update.mock.calls.at(-1)[1];
      expect(JSON.stringify(fresh)).toContain('✓ Codex CLI (current)');
      expect(buttonsOf(fresh).find(button => button.behaviors[0].value.value === 'all')!.type).toBe('primary');
    } finally { service.destroy(); }
  });

  it('hides the global warning for thread scope and offers follow-global only with an override', async () => {
    const withGlobal = present(backendMenu({ followsGlobal: true }));
    expect(buttonsOf(withGlobal.elements).some(button => button.behaviors[0].value.op === 'follow_global')).toBe(false);
    const { elements } = present(backendMenu({ followsGlobal: false, threadId: 'thread-2' }), 'card-2');
    const toast = await cards.click('owner', 'card-2', clickPayload(elements, 'follow_global'));
    expect(toast).toContain('global');
    expect(transport.send).toHaveBeenCalledTimes(1);
    const action = transport.send.mock.calls.at(-1)[1];
    expect(action).toMatchObject({ operation: 'follow_global', threadId: 'thread-2' });
    expect(action.value).toBeUndefined();
    expect(action.scope).toBeUndefined();
  });

  it('applies native choices immediately, emits view for target backends and honors reset support', async () => {
    const { elements } = present(modelMenu());
    // Immediate choice submission without a confirmation step.
    const toast = await cards.click('owner', 'card-1', clickPayload(elements, 'apply', 'sonnet'));
    expect(toast).toContain('Applying');
    const action = transport.send.mock.calls.at(-1)[1];
    expect(action).toMatchObject({ type: 'settings_action', operation: 'apply', value: 'sonnet', snapshotId: 'snap-model' });
    await cards.resolve('device', { type: 'settings_result', messageId: action.messageId, openId: 'owner',
      threadId: 'thread-1', snapshotId: 'snap-model', success: true,
      menu: modelMenu({ targetBackend: 'codex', configuredValue: 'gpt-5', choices: [{ value: 'gpt-5', label: 'GPT-5' }] }), timestamp: Date.now() });
    await flush();
    const patched = JSON.stringify(transport.update.mock.calls.at(-1)[1]);
    expect(patched).toContain('GPT-5');
    // Fresh menu state replaced the old target; effort lists/buttons from the old model are gone.
    expect(patched).not.toContain('"value":"haiku"');
    // Target backend switch emits a view, not a mutation.
    const viewPayload = clickPayload(transport.update.mock.calls.at(-1)[1], 'view', 'kimi');
    await cards.click('owner', 'card-1', viewPayload);
    expect(transport.send.mock.calls.at(-1)[1]).toMatchObject({ operation: 'view', targetBackend: 'kimi' });
  });

  it('omits the reset control without support and rejects forged reset clicks', async () => {
    const { elements } = present(modelMenu({ supportsReset: false }));
    expect(buttonsOf(elements).some(button => button.behaviors[0].value.op === 'reset')).toBe(false);
    const anyButton = buttonsOf(elements)[0].behaviors[0].value;
    await expect(cards.click('owner', 'card-1', { ...anyButton, op: 'reset' })).rejects.toThrow('not available');
    expect(transport.send).not.toHaveBeenCalled();
  });

  it('binds callbacks to the owner, current device, delivered card and snapshot values only', async () => {
    const { elements } = present(modelMenu());
    const choice = clickPayload(elements, 'apply', 'opus');
    await expect(cards.click('stranger', 'card-1', choice)).rejects.toThrow('another user');
    await expect(cards.click('owner', 'forged-card', choice)).rejects.toThrow('expired');
    await expect(cards.click('owner', 'card-1', { ...choice, id: 'forged' })).rejects.toThrow('expired');
    // A value outside the stored snapshot is never sent.
    await expect(cards.click('owner', 'card-1', { ...choice, value: 'invented-model' })).rejects.toThrow('not available');
    // A revision from the future or past cannot drive a mutation.
    await expect(cards.click('owner', 'card-1', { ...choice, rev: choice.rev + 1 })).rejects.toThrow('outdated');
    await expect(cards.click('owner', 'card-1', { ...choice, rev: choice.rev - 1 })).rejects.toThrow('outdated');
    transport.ownsDevice.mockResolvedValue(false);
    await expect(cards.click('owner', 'card-1', choice)).rejects.toThrow('another user');
    transport.ownsDevice.mockResolvedValue(true);
    transport.available.mockReturnValue(false);
    await expect(cards.click('owner', 'card-1', choice)).rejects.toThrow('offline');
    expect(transport.send).not.toHaveBeenCalled();
  });

  it('suppresses double-clicks while pending and applies only the matching result', async () => {
    const { elements } = present(modelMenu());
    await cards.click('owner', 'card-1', clickPayload(elements, 'apply', 'opus'));
    const request = transport.send.mock.calls[0][1];
    const again = await cards.click('owner', 'card-1', clickPayload(elements, 'apply', 'opus'));
    expect(again).toContain('Waiting');
    expect(transport.send).toHaveBeenCalledTimes(1);
    // A result with a mismatched snapshot cannot resolve the pending request.
    await cards.resolve('device', { type: 'settings_result', messageId: request.messageId, openId: 'owner',
      threadId: 'thread-1', snapshotId: 'other-snapshot', success: true, timestamp: Date.now() });
    const stillPending = await cards.click('owner', 'card-1', clickPayload(elements, 'apply', 'opus'));
    expect(stillPending).toContain('Waiting');
    await cards.resolve('device', { type: 'settings_result', messageId: request.messageId, openId: 'owner',
      threadId: 'thread-1', snapshotId: 'snap-model', success: false, error: 'Model not available for this account', timestamp: Date.now() });
    await flush();
    expect(JSON.stringify(transport.update.mock.calls.at(-1)[1])).toContain('Model not available for this account');
  });

  it('treats a timeout as unknown and retries confirmation with the same immutable request ID', async () => {
    const { elements } = present(modelMenu());
    await cards.click('owner', 'card-1', clickPayload(elements, 'apply', 'opus'));
    const request = transport.send.mock.calls[0][1];
    await vi.advanceTimersByTimeAsync(20_000);
    expect(JSON.stringify(transport.update.mock.calls.at(-1)[1])).toContain('may or may not have been applied');
    const unknown = transport.update.mock.calls.at(-1)[1];
    expect(buttonsOf(unknown).filter(button => button.behaviors[0].value.op === 'apply').every(button => button.disabled)).toBe(true);
    await cards.click('owner', 'card-1', clickPayload(unknown, 'retry'));
    expect(transport.send).toHaveBeenCalledTimes(2);
    expect(transport.send.mock.calls[1][1]).toEqual(request);
    await cards.resolve('device', { type: 'settings_result', messageId: request.messageId, openId: 'owner',
      threadId: 'thread-1', snapshotId: 'snap-model', success: true, timestamp: Date.now() });
    await flush();
    expect(JSON.stringify(transport.update.mock.calls.at(-1)[1])).toContain('Applied.');
    expect(buttonsOf(transport.update.mock.calls.at(-1)[1])).toHaveLength(0);
  });

  it('fails honestly when the CLI cannot be reached and never claims success', async () => {
    const { elements } = present(modelMenu());
    transport.send.mockResolvedValue(false);
    await expect(cards.click('owner', 'card-1', clickPayload(elements, 'apply', 'opus'))).rejects.toThrow('Could not contact');
    await flush();
    expect(JSON.stringify(transport.update.mock.calls.at(-1)[1])).toContain('Could not contact');
  });

  it('deduplicates a lost-ACK retry through the actual CLI settings service', async () => {
    let revision = 'before';
    let configured = 'opus';
    let acknowledge = false;
    const preference = vi.fn(async (_thread: string, _backend: string, _kind: string, value: string | undefined) => {
      configured = value!; revision = 'after'; return { success: true };
    });
    const service = new SettingsService({
      state: () => ({ threadId: 'thread-1', threadName: 'default', coordinatorBackend: 'claude', followsGlobal: true,
        revision, configuredModels: { claude: configured }, configuredEfforts: {}, delegationEnabled: true }),
      backends: async () => modelMenu().backends,
      catalog: async () => ({ choices: modelMenu().choices, effectiveSource: 'configured', supportsReset: true }),
      busy: () => false, threads: () => ['thread-1'], exclusive: (_target, body) => body(),
      backend: async () => ({ success: true }), preference,
      delegationSupported: () => true, delegation: async () => ({ success: true }),
    });
    transport.send.mockImplementation(async (_device: string, request: any) => {
      const result = await service.action(request);
      if (acknowledge) await cards.resolve('device', result);
      return true;
    });
    const menu = await service.open('model', 'thread-1', 'owner');
    const { elements } = present(menu);
    await cards.click('owner', 'card-1', clickPayload(elements, 'apply', 'sonnet'));
    expect(preference).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    const original = transport.send.mock.calls[0][1];
    acknowledge = true;
    await cards.click('owner', 'card-1', clickPayload(transport.update.mock.calls.at(-1)[1], 'retry'));
    await flush();
    expect(preference).toHaveBeenCalledTimes(1);
    expect(transport.send.mock.calls[1][1]).toEqual(original);
    expect(JSON.stringify(transport.update.mock.calls.at(-1)[1])).toContain('Setting applied.');
    expect(JSON.stringify(transport.update.mock.calls.at(-1)[1])).toContain('sonnet');
    service.destroy();
  });

  it('accepts a matching late acknowledgement but never revives a superseded card', async () => {
    const first = present(modelMenu());
    await cards.click('owner', 'card-1', clickPayload(first.elements, 'apply', 'opus'));
    const request = transport.send.mock.calls[0][1];
    await vi.advanceTimersByTimeAsync(20_000);
    await cards.resolve('device', { type: 'settings_result', messageId: request.messageId, openId: 'owner',
      threadId: 'thread-1', snapshotId: 'snap-model', success: true, timestamp: Date.now() });
    await flush();
    expect(JSON.stringify(transport.update.mock.calls.at(-1)[1])).toContain('Applied.');
    const second = present(modelMenu({ snapshotId: 'new-snapshot' }), 'card-2');
    const before = JSON.stringify(second.elements);
    await cards.resolve('device', { type: 'settings_result', messageId: request.messageId, openId: 'owner',
      threadId: 'thread-1', snapshotId: 'snap-model', success: true, menu: modelMenu(), timestamp: Date.now() });
    await flush();
    expect(JSON.stringify(second.elements)).toBe(before);
    await expect(cards.click('owner', 'card-1', clickPayload(first.elements, 'apply', 'opus'))).rejects.toThrow('Applied.');
  });

  it('revalidates binding after asynchronous ownership lookup races with disconnect', async () => {
    const { elements } = present(modelMenu());
    let release!: (allowed: boolean) => void;
    transport.ownsDevice.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = resolve; }));
    const clicking = cards.click('owner', 'card-1', clickPayload(elements, 'apply', 'opus'));
    const failure = expect(clicking).rejects.toThrow('expired');
    cards.disconnect('device');
    release(true);
    await failure;
    expect(transport.send).not.toHaveBeenCalled();
  });

  it('lets a busy preference menu refresh while keeping all mutations disabled', async () => {
    const { elements } = present(modelMenu({ busy: true, choices: [] }));
    const refresh = buttonsOf(elements).find(button => button.text.content === 'Refresh');
    expect(refresh.disabled).toBe(false);
    expect(buttonsOf(elements).filter(button => ['apply', 'reset'].includes(button.behaviors[0].value.op)).every(button => button.disabled)).toBe(true);
    await cards.click('owner', 'card-1', refresh.behaviors[0].value);
    const request = transport.send.mock.calls[0][1];
    expect(request).toMatchObject({ operation: 'view', targetBackend: 'claude' });
    await cards.resolve('device', { type: 'settings_result', messageId: request.messageId, openId: 'owner',
      threadId: 'thread-1', snapshotId: 'snap-model', success: true, menu: modelMenu({ snapshotId: 'idle-snapshot' }), timestamp: Date.now() });
    await flush();
    expect(buttonsOf(transport.update.mock.calls.at(-1)[1]).some(button => button.behaviors[0].value.op === 'apply' && !button.disabled)).toBe(true);
  });

  it('fits ten Codex models, native speeds and all eight backend targets on one card', async () => {
    transport.speedAvailable = vi.fn(() => true);
    const ids = ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.3-codex-spark',
      'gpt-5.2', 'gpt-5.2-codex', 'gpt-5.1-codex-max', 'gpt-5.1-codex-mini', 'gpt-5.1'];
    const { elements } = present(modelMenu({
      coordinatorBackend: 'codex', targetBackend: 'codex', configuredValue: ids[0], effectiveValue: ids[0], defaultValue: ids[0],
      choices: ids.map(value => ({ value, label: value.toUpperCase(), description: 'Native coding and reasoning model.' })),
      speed: { choices: [
        { value: 'default', label: 'Standard', description: 'Use standard processing.' },
        { value: 'priority', label: 'Fast', description: 'Faster processing at a higher usage rate.' },
      ] },
    }));
    const header = { title: { tag: 'plain_text', content: '🎯 Model settings' }, template: 'blue' };
    const card = { schema: '2.0', header, body: { elements } };
    expect(taggedNodes(card)).toBeLessThanOrEqual(90);
    expect(Buffer.byteLength(JSON.stringify(card))).toBeLessThanOrEqual(16 * 1024);
    const buttons = buttonsOf(elements);
    expect(buttons.filter(b => b.behaviors[0].value.op === 'apply').map(b => b.behaviors[0].value.value)).toEqual(ids);
    expect(buttons.some(b => b.behaviors[0].value.op === 'page')).toBe(false);
    for (const [value] of BACKENDS) clickPayload(elements, 'view', value);
    expect(buttons.find(b => b.text.content === 'Refresh')?.disabled).toBe(false);
    clickPayload(elements, 'reset');
    clickPayload(elements, 'speed_apply', 'default');
    clickPayload(elements, 'speed_apply', 'priority');
    clickPayload(elements, 'speed_reset');
    await cards.click('owner', 'card-1', clickPayload(elements, 'apply', ids[9]));
    expect(transport.send.mock.calls.at(-1)[1]).toMatchObject({ operation: 'apply', snapshotId: 'snap-model', value: ids[9] });
  });

  it('paginates large catalogs locally without CLI round-trips', async () => {
    const choices = Array.from({ length: 40 }, (_, index) => ({ value: `model-${index}`, label: `Model ${index}` }));
    const { elements } = present(modelMenu({ choices, omittedChoices: 5 }));
    const pageCount = buttonsOf(elements).filter(button => button.behaviors[0].value.op === 'apply').length;
    expect(JSON.stringify(elements)).toContain(`${pageCount} of 40 choices on this page`);
    expect(JSON.stringify(elements)).toContain('Page 1 of');
    expect(JSON.stringify(elements)).toContain('5 more via the text command');
    expect(JSON.stringify(elements)).toContain('Model 0');
    expect(pageCount).toBeLessThan(40);
    await cards.click('owner', 'card-1', clickPayload(elements, 'page', '1'));
    expect(transport.send).not.toHaveBeenCalled();
    await flush();
    const patched = transport.update.mock.calls.at(-1)[1];
    expect(JSON.stringify(patched)).toContain('Page 2 of');
    expect(clickPayload(patched, 'apply', `model-${pageCount}`)).toBeDefined();
    expect(JSON.stringify(patched)).not.toContain('Model 0"');
    await expect(cards.click('owner', 'card-1', { ...clickPayload(patched, 'page', '2'), value: '9' })).rejects.toThrow('page');
  });

  it.each(['model', 'effort'] as const)('shows every %s choice that fits, including more than eight', async kind => {
    const choices = Array.from({ length: 12 }, (_, index) => ({ value: `choice-${index}`, label: `Choice ${index}` }));
    const { elements } = present(modelMenu({ kind, choices }));
    const buttons = buttonsOf(elements);
    expect(buttons.filter(button => button.behaviors[0].value.op === 'apply').map(button => button.behaviors[0].value.value))
      .toEqual(choices.map(choice => choice.value));
    expect(buttons.some(button => button.behaviors[0].value.op === 'page')).toBe(false);
    // Include the real header, not just top-level body elements.
    const header = { title: { tag: 'plain_text', content: kind === 'model' ? '🎯 Model settings' : '⚡ Effort settings' }, template: 'blue' };
    expect(taggedNodes({ header, elements })).toBeLessThanOrEqual(90);
    expect(Buffer.byteLength(JSON.stringify({ header, elements }))).toBeLessThanOrEqual(16 * 1024);
    await cards.click('owner', 'card-1', clickPayload(elements, 'apply', 'choice-11'));
    expect(transport.send.mock.calls.at(-1)[1]).toMatchObject({ operation: 'apply', value: 'choice-11' });
  });

  it.each([false, true])('packs every choice within complete node/byte budgets (long native values=%s)', async longValues => {
    const choices = Array.from({ length: 40 }, (_, index) => ({
      value: longValues ? `value-${index}-${'\u6a21'.repeat(500)}` : `value-${index}`,
      label: `Choice ${index}`,
    }));
    const { elements: initial } = present(modelMenu({ choices, threadName: 't'.repeat(80) }));
    let elements = initial;
    const seen: string[] = [];
    const pageSizes: number[] = [];
    for (let iteration = 0; iteration < choices.length; iteration++) {
      const header = { title: { tag: 'plain_text', content: '🎯 Model settings' }, template: 'blue' };
      expect(taggedNodes({ header, elements })).toBeLessThanOrEqual(90);
      expect(Buffer.byteLength(JSON.stringify({ header, elements }))).toBeLessThanOrEqual(16 * 1024);
      const buttons = buttonsOf(elements);
      const onPage = buttons.filter(button => button.behaviors[0].value.op === 'apply');
      expect(onPage.length).toBeGreaterThan(0);
      seen.push(...onPage.map(button => button.behaviors[0].value.value));
      pageSizes.push(onPage.length);
      const next = buttons.find(button => button.text.content === 'Next ▶' && !button.disabled);
      if (!next) break;
      await cards.click('owner', 'card-1', next.behaviors[0].value);
      await flush();
      elements = transport.update.mock.calls.at(-1)[1];
    }
    expect(seen).toEqual(choices.map(choice => choice.value));
    expect(transport.send).not.toHaveBeenCalled();
    if (longValues) expect(Math.max(...pageSizes)).toBeLessThan(9);
    else expect(pageSizes[0]).toBeGreaterThan(8);
    // Applying an option from the final page retains its exact opaque value.
    await cards.click('owner', 'card-1', clickPayload(elements, 'apply', choices.at(-1)!.value));
    expect(transport.send.mock.calls.at(-1)[1].value).toBe(choices.at(-1)!.value);
  });

  it('rechecks complete capacity for pending, rejected and timed-out states without losing controls', async () => {
    const { elements } = present(modelMenu({ choices: Array.from({ length: 12 }, (_, index) => ({ value: `m-${index}`, label: `Model ${index}` })) }));
    const oldChoice = clickPayload(elements, 'apply', 'm-11');
    await cards.click('owner', 'card-1', oldChoice);
    await flush();
    const request = transport.send.mock.calls.at(-1)[1];
    const checkBudget = () => {
      const [, body, header] = transport.update.mock.calls.at(-1);
      expect(taggedNodes({ header, elements: body })).toBeLessThanOrEqual(90);
      expect(Buffer.byteLength(JSON.stringify({ header, elements: body }))).toBeLessThanOrEqual(16 * 1024);
      expect(buttonsOf(body).length).toBeGreaterThan(0);
      return body;
    };
    expect(buttonsOf(checkBudget()).filter(button => button.behaviors[0].value.op === 'apply').every(button => button.disabled)).toBe(true);
    await cards.resolve('device', { type: 'settings_result', messageId: request.messageId, openId: 'owner', threadId: 'thread-1',
      snapshotId: 'snap-model', success: false, error: '<&'.repeat(150), timestamp: Date.now() });
    await flush();
    const rejected = checkBudget();
    await expect(cards.click('owner', 'card-1', oldChoice)).rejects.toThrow('outdated');
    await cards.click('owner', 'card-1', clickPayload(rejected, 'apply', 'm-0'));
    await vi.advanceTimersByTimeAsync(20_001);
    await flush();
    expect(buttonsOf(checkBudget()).some(button => button.text.content === 'Retry confirmation')).toBe(true);
  });

  it('keeps byte-limited page boundaries stable when callback revisions gain digits', async () => {
    const choices = Array.from({ length: 60 }, (_, index) => ({
      value: `v-${index}-${'\u6a21'.repeat(433)}`, label: `Choice ${index}`,
    }));
    let { elements } = present(modelMenu({ choices, threadName: 'Example', configuredValue: undefined,
      effectiveValue: undefined, defaultValue: undefined, effectiveSource: 'unknown',
      backends: BACKENDS.map(([value]) => ({ value, label: value, installed: true })) }));
    const seen: string[] = [];
    let lastRevision = 0;
    for (let iteration = 0; iteration < choices.length; iteration++) {
      const buttons = buttonsOf(elements);
      seen.push(...buttons.filter(button => button.behaviors[0].value.op === 'apply').map(button => button.behaviors[0].value.value));
      lastRevision = buttons[0].behaviors[0].value.rev;
      const next = buttons.find(button => button.text.content === 'Next ▶' && !button.disabled);
      if (!next) break;
      await cards.click('owner', 'card-1', next.behaviors[0].value);
      await flush();
      const [, body, header] = transport.update.mock.calls.at(-1);
      expect(taggedNodes({ header, elements: body })).toBeLessThanOrEqual(90);
      expect(Buffer.byteLength(JSON.stringify({ schema: '2.0', header, body: { elements: body } }))).toBeLessThanOrEqual(16 * 1024);
      elements = body;
    }
    expect(lastRevision).toBeGreaterThanOrEqual(10);
    expect(seen).toEqual(choices.map(choice => choice.value));
    expect(new Set(seen).size).toBe(choices.length);
    expect(transport.send).not.toHaveBeenCalled();
  });

  it('renders markup-shaped labels literally and escapes markdown sections', async () => {
    const { elements } = present(modelMenu());
    const button = buttonsOf(elements).find(candidate => candidate.behaviors[0].value.value === 'sonnet')!;
    expect(button.text.tag).toBe('plain_text');
    expect(button.text.content).toBe('Sonnet **bold** <at id=all>x</at>');
    const markdown = JSON.stringify(elements.filter(element => element.tag === 'markdown'));
    expect(markdown).not.toContain('<at id=all>');
  });

  it('supersedes older cards for the same thread and kind', async () => {
    present(backendMenu());
    const newer = cards.present({ openId: 'owner', deviceId: 'device', menu: backendMenu({ snapshotId: 'snap-2' }), requestMessageId: 'req-2' });
    newer!.deliver(['card-2']);
    await flush();
    expect(JSON.stringify(transport.update.mock.calls.at(-1)[1])).toContain('Superseded');
    await expect(cards.click('owner', 'card-1', { id: 'forged', rev: 1, op: 'apply' })).rejects.toThrow('expired');
  });

  it('invalidates live controls on disconnect and rejects expired menus at presentation', () => {
    expect(cards.present({ openId: 'owner', deviceId: 'device', menu: backendMenu({ expiresAt: Date.now() - 1 }), requestMessageId: 'req-x' })).toBeUndefined();
    const { elements } = present(backendMenu());
    const choice = clickPayload(elements, 'apply', 'codex');
    cards.disconnect('device');
    return expect(cards.click('owner', 'card-1', choice)).rejects.toThrow('expired');
  });

  it('never evicts a menu with a pending request under capacity pressure', async () => {
    const { elements } = present(modelMenu());
    await cards.click('owner', 'card-1', clickPayload(elements, 'apply', 'opus'));
    for (let index = 0; index < 150; index++) {
      cards.present({ openId: 'owner', deviceId: 'device', menu: modelMenu({ snapshotId: `s-${index}`, threadId: `t-${index % 90}` }), requestMessageId: `r-${index}` });
    }
    await cards.resolve('device', { type: 'settings_result', messageId: transport.send.mock.calls[0][1].messageId,
      openId: 'owner', threadId: 'thread-1', snapshotId: 'snap-model', success: true, notice: 'Done', timestamp: Date.now() });
    await flush();
    expect(JSON.stringify(transport.update.mock.calls.at(-1)[1])).toContain('Done');
  });

  it('degrades to a static card when a delivery split across chunks', async () => {
    const prepared = cards.present({ openId: 'owner', deviceId: 'device', menu: backendMenu(), requestMessageId: 'req-1' })!;
    prepared.deliver(['card-a', 'card-b']);
    await flush();
    for (const call of transport.update.mock.calls) {
      expect(JSON.stringify(call[1])).toContain('could not stay interactive');
      expect(buttonsOf(call[1])).toHaveLength(0);
    }
  });

  it('separates the backend card into headed sections with subtitles and dividers', () => {
    const { elements } = present(backendMenu());
    const sectionIndex = (title: string) => elements.findIndex(element => element.tag === 'markdown' && element.content === title);
    const choose = sectionIndex('**1 · Choose backend**');
    const scope = sectionIndex('**2 · Apply to**');
    expect(choose).toBeGreaterThan(-1);
    expect(choose).toBeLessThan(scope);
    expect(sectionIndex('**3 · Confirm**')).toBe(-1);
    // Every section opens with a divider and a brief notation-size subtitle.
    for (const index of [choose, scope]) {
      expect(elements[index - 1]).toEqual({ tag: 'hr' });
      expect(elements[index + 1]).toMatchObject({ tag: 'markdown', text_size: 'notation' });
    }
    expect(elements[choose + 1].content).toContain('Current: **Claude Code**');
    expect(elements[choose + 1].content).toContain('switch this thread immediately');
    expect(elements[scope + 1].content).toContain('Scope buttons only set where the next backend click applies');
    expect(elements[scope + 1].content).toContain('device-wide backend for this thread only');
    // Controls live inside their own sections, not stacked together.
    const between = (from: number, to: number) => buttonsOf(elements.slice(from + 1, to));
    expect(between(choose, scope).every(button => button.behaviors[0].value.op === 'apply')).toBe(true);
    expect(new Set(between(scope, elements.length).map(button => button.behaviors[0].value.op))).toEqual(new Set(['draft_scope', 'follow_global']));
    expect(buttonsOf(elements).some(button => button.text.content === 'Confirm')).toBe(false);
  });

  it('checks Current thread by default and moves the explicit check with the scope draft', async () => {
    const { elements } = present(backendMenu());
    const scopeOf = (root: any[]) => buttonsOf(root).filter(button => button.behaviors[0].value.op === 'draft_scope');
    expect(scopeOf(elements).find(button => button.behaviors[0].value.value === 'thread')!.text.content).toBe('✓ Current thread');
    expect(scopeOf(elements).find(button => button.behaviors[0].value.value === 'all')!.text.content).toBe('All threads');
    expect(scopeOf(elements).find(button => button.behaviors[0].value.value === 'thread')!.type).toBe('primary');
    expect(scopeOf(elements).find(button => button.behaviors[0].value.value === 'all')!.type).toBe('default');
    await cards.click('owner', 'card-1', clickPayload(elements, 'draft_scope', 'all'));
    await flush();
    const patched = transport.update.mock.calls.at(-1)[1];
    expect(scopeOf(patched).find(button => button.behaviors[0].value.value === 'thread')!.text.content).toBe('Current thread');
    expect(scopeOf(patched).find(button => button.behaviors[0].value.value === 'all')!.text.content).toBe('✓ All threads');
    expect(scopeOf(patched).find(button => button.behaviors[0].value.value === 'thread')!.type).toBe('default');
    expect(scopeOf(patched).find(button => button.behaviors[0].value.value === 'all')!.type).toBe('primary');
    expect(JSON.stringify(patched)).toContain('clears per-thread backend overrides');
    await cards.click('owner', 'card-1', { ...clickPayload(patched, 'draft_scope', 'thread') });
    await flush();
    const restored = transport.update.mock.calls.at(-1)[1];
    expect(scopeOf(restored).find(button => button.behaviors[0].value.value === 'thread')!.text.content).toBe('✓ Current thread');
    expect(scopeOf(restored).find(button => button.behaviors[0].value.value === 'thread')!.type).toBe('primary');
    expect(scopeOf(restored).find(button => button.behaviors[0].value.value === 'all')!.type).toBe('default');
    expect(transport.send).not.toHaveBeenCalled();
    expect(JSON.stringify(restored)).not.toContain('clears per-thread');
  });

  it('applies to the current thread with one click and changes selection only after acknowledgement', async () => {
    const { elements } = present(backendMenu());
    const backendsOf = (root: any[]) => buttonsOf(root).filter(button => button.behaviors[0].value.op === 'apply');
    const initial = backendsOf(elements).find(button => button.behaviors[0].value.value === 'claude')!;
    expect(initial.text.content).toBe('✓ Claude Code (current)');
    expect(initial.type).toBe('primary');
    await cards.click('owner', 'card-1', clickPayload(elements, 'apply', 'codex'));
    const request = transport.send.mock.calls[0][1];
    expect(request).toMatchObject({ operation: 'apply', value: 'codex', scope: 'thread' });
    await flush();
    const patched = transport.update.mock.calls.at(-1)[1];
    expect(backendsOf(patched).every(button => button.disabled)).toBe(true);
    const current = backendsOf(patched).find(button => button.behaviors[0].value.value === 'claude')!;
    expect(current.text.content).toBe('✓ Claude Code (current)');
    expect(current.type).toBe('primary');
    expect(await cards.click('owner', 'card-1', clickPayload(elements, 'apply', 'agy'))).toContain('Waiting');
    expect(await cards.click('owner', 'card-1', clickPayload(elements, 'draft_scope', 'all'))).toContain('Waiting');
    expect(transport.send).toHaveBeenCalledTimes(1);
    await cards.resolve('device', { ...request, type: 'settings_result', success: true,
      menu: backendMenu({ snapshotId: 'next', coordinatorBackend: 'codex', targetBackend: 'codex' }) });
    await flush();
    const applied = transport.update.mock.calls.at(-1)[1];
    expect(backendsOf(applied).find(button => button.behaviors[0].value.value === 'codex')!.text.content).toBe('✓ Codex CLI (current)');
    expect(backendsOf(applied).find(button => button.behaviors[0].value.value === 'codex')!.type).toBe('primary');
  });

  it('keeps follow-global thread-only even when the next-click scope is all', async () => {
    const { elements } = present(backendMenu({ followsGlobal: false }));
    await cards.click('owner', 'card-1', clickPayload(elements, 'draft_scope', 'all'));
    await flush();
    const patched = transport.update.mock.calls.at(-1)[1];
    const follow = buttonsOf(patched).find(button => button.behaviors[0].value.op === 'follow_global')!;
    expect(follow.text.content).toBe('Follow global (this thread)');
    await cards.click('owner', 'card-1', clickPayload(patched, 'follow_global'));
    const request = transport.send.mock.calls[0][1];
    expect(request).toMatchObject({ operation: 'follow_global' });
    expect(request.scope).toBeUndefined();
    await cards.resolve('device', { ...request, type: 'settings_result', success: true,
      menu: backendMenu({ snapshotId: 'next', followsGlobal: true }) });
    await flush();
    const applied = transport.update.mock.calls.at(-1)[1];
    const scope = buttonsOf(applied).filter(button => button.behaviors[0].value.op === 'draft_scope');
    expect(scope.find(button => button.behaviors[0].value.value === 'thread')!.text.content).toBe('✓ Current thread');
    expect(buttonsOf(applied).some(button => button.behaviors[0].value.op === 'follow_global')).toBe(false);
  });

  it('orders the model card as target backend, choices for that target, then secondary actions', () => {
    const { elements } = present(modelMenu());
    const sectionIndex = (title: string) => elements.findIndex(element => element.tag === 'markdown' && typeof element.content === 'string' && element.content.startsWith(title));
    const target = sectionIndex('**1 · Target backend**');
    const choices = sectionIndex('**2 · Model for');
    const actions = sectionIndex('**3 · More actions**');
    expect(target).toBeGreaterThan(-1);
    expect(target).toBeLessThan(choices);
    expect(choices).toBeLessThan(actions);
    expect(elements[choices].content).toBe('**2 · Model for Claude Code**');
    expect(elements[target + 1].content).toContain("never switches the conversation's backend");
    expect(elements[choices + 1].content).toContain('apply it immediately');
    expect(elements[choices + 1].content).toContain('future workers');
    for (const index of [target, choices, actions]) expect(elements[index - 1]).toEqual({ tag: 'hr' });
    // The target backend and the configured choice carry explicit checks.
    const targetButtons = buttonsOf(elements).filter(button => button.behaviors[0].value.op === 'view');
    expect(targetButtons.find(button => button.behaviors[0].value.value === 'claude')!.text.content).toBe('✓ Claude Code');
    const opus = buttonsOf(elements).find(button => button.behaviors[0].value.value === 'opus')!;
    expect(opus.text.content).toBe('✓ Opus');
    expect(opus.type).toBe('primary');
    // Disabled choices keep their literal reason on the button.
    expect(buttonsOf(elements).find(button => button.behaviors[0].value.value === 'haiku')!.text.content).toBe('Haiku (Not entitled)');
  });

  it.each(['model', 'effort'] as const)('separates the main backend from other %s targets, even while viewing a worker backend', async kind => {
    const { elements } = present(modelMenu({ kind, coordinatorBackend: 'claude', targetBackend: 'codex',
      backends: backendMenu().backends }));
    const main = elements.findIndex(element => element.content === '**Main backend · current thread**');
    const others = elements.findIndex(element => element.content === '**Other backends · worker preferences**');
    const choices = elements.findIndex(element => element.content === `**2 · ${kind === 'model' ? 'Model' : 'Effort'} for Codex CLI**`);
    expect(main).toBeGreaterThan(-1);
    expect(others).toBeGreaterThan(main);
    expect(choices).toBeGreaterThan(others);
    expect(elements[others - 1]).toEqual({ tag: 'hr' });
    const mainButtons = buttonsOf(elements.slice(main, others));
    expect(mainButtons.map(button => button.behaviors[0].value.value)).toEqual(['claude']);
    expect(mainButtons[0].type).toBe('default');
    const workerButtons = buttonsOf(elements.slice(others, choices));
    expect(workerButtons.map(button => button.behaviors[0].value.value)).toEqual(BACKENDS.filter(([value]) => value !== 'claude').map(([value]) => value));
    expect(workerButtons.find(button => button.behaviors[0].value.value === 'codex')!.type).toBe('primary');
    expect(workerButtons.find(button => button.behaviors[0].value.value === 'pi')!.disabled).toBe(true);
    await cards.click('owner', 'card-1', mainButtons[0].behaviors[0].value);
    expect(transport.send.mock.calls.at(-1)[1]).toMatchObject({ operation: 'view', targetBackend: 'claude' });
    expect(transport.send.mock.calls.at(-1)[1]).not.toHaveProperty('value');
  });

  it('does not invent a selectable main backend absent from the snapshot', () => {
    const { elements } = present(modelMenu({ coordinatorBackend: 'claude', targetBackend: 'codex',
      backends: [{ value: 'codex', label: 'Codex CLI', installed: true }] }));
    expect(JSON.stringify(elements)).toContain('claude is not available in this menu');
    expect(buttonsOf(elements).some(button => button.behaviors[0].value.value === 'claude')).toBe(false);
  });

  it('separates native effort choices from the target backend and applies without Confirm', async () => {
    const { elements } = present(modelMenu({ kind: 'effort', targetBackend: 'codex',
      configuredValue: 'medium', effectiveValue: 'medium', defaultValue: 'low',
      choices: [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }] }));
    const target = elements.findIndex(element => element.content === '**1 · Target backend**');
    const choices = elements.findIndex(element => element.content === '**2 · Effort for Codex CLI**');
    const actions = elements.findIndex(element => element.content === '**3 · More actions**');
    expect(target).toBeGreaterThan(-1);
    expect(choices).toBeGreaterThan(target);
    expect(actions).toBeGreaterThan(choices);
    expect(elements[choices - 1]).toEqual({ tag: 'hr' });
    const medium = buttonsOf(elements.slice(choices, actions)).find(button => button.behaviors[0].value.value === 'medium')!;
    expect(medium.text.content).toBe('✓ Medium');
    expect(medium.type).toBe('primary');
    expect(buttonsOf(elements).some(button => button.text.content === 'Confirm')).toBe(false);
    await cards.click('owner', 'card-1', clickPayload(elements, 'apply', 'high'));
    const action = transport.send.mock.calls.at(-1)[1];
    expect(action).toMatchObject({ type: 'settings_action', operation: 'apply', snapshotId: 'snap-model', value: 'high' });
    // The CLI's immutable snapshot supplies kind and target; apply does not override either.
    expect(action).not.toHaveProperty('kind');
    expect(action).not.toHaveProperty('targetBackend');
  });

  it.each([
    { configuredValue: undefined, effectiveValue: 'opus', selected: 'opus' },
    { configuredValue: 'sonnet', effectiveValue: 'opus', selected: 'sonnet' },
    { configuredValue: undefined, effectiveValue: undefined, selected: undefined },
  ])('marks only a known model selection without guessing (%j)', ({ configuredValue, effectiveValue, selected }) => {
    const { elements } = present(modelMenu({ configuredValue, effectiveValue,
      choices: [{ value: 'opus', label: 'Opus' }, { value: 'sonnet', label: 'Sonnet' }] }));
    const choices = buttonsOf(elements).filter(button => button.behaviors[0].value.op === 'apply');
    const checked = choices.filter(button => button.text.content.startsWith('✓ '));
    expect(checked.map(button => button.behaviors[0].value.value)).toEqual(selected ? [selected] : []);
    expect(choices.filter(button => button.type === 'primary')).toEqual(checked);
  });

  it('keeps sectioned cards within node and byte budgets under long labels and pagination', async () => {
    const long = 'x'.repeat(78);
    const model = present(modelMenu({
      backends: BACKENDS.map(([value]) => ({ value, label: `${value}-${long}`, installed: value !== 'pi',
        ...(value === 'pi' ? { reason: long } : {}) })),
      choices: Array.from({ length: 40 }, (_, index) => ({ value: `m-${index}`, label: `${index}-${long}`,
        ...(index === 3 ? { disabled: true, reason: long } : {}) })),
      omittedChoices: 7, supportsReset: true,
    }));
    expect(taggedNodes(model.elements)).toBeLessThanOrEqual(90);
    expect(Buffer.byteLength(JSON.stringify(model.elements))).toBeLessThanOrEqual(16 * 1024);
    await cards.click('owner', 'card-1', clickPayload(model.elements, 'page', '1'));
    await flush();
    const pageTwo = transport.update.mock.calls.at(-1)[1];
    expect(taggedNodes(pageTwo)).toBeLessThanOrEqual(90);
    expect(Buffer.byteLength(JSON.stringify(pageTwo))).toBeLessThanOrEqual(16 * 1024);

    const backend = present(backendMenu({
      backends: BACKENDS.map(([value]) => ({ value, label: `${value}-${long}`, installed: value !== 'pi' && value !== 'zcode',
        ...((value === 'pi' || value === 'zcode') ? { reason: long } : {}) })),
    }), 'card-2');
    expect(taggedNodes(backend.elements)).toBeLessThanOrEqual(90);
    expect(Buffer.byteLength(JSON.stringify(backend.elements))).toBeLessThanOrEqual(16 * 1024);
    // Long labels stay bounded; the effective backend is still named in the subtitle.
    expect(JSON.stringify(backend.elements)).toContain('Current: **claude-');
    for (const button of buttonsOf(backend.elements)) expect(button.text.content.length).toBeLessThanOrEqual(80);
  });
});

describe('sanitizeSettingsMenu', () => {
  it('rejects malformed menus and bounds untrusted fields', () => {
    expect(sanitizeSettingsMenu(undefined)).toBeUndefined();
    expect(sanitizeSettingsMenu({ kind: 'backend' })).toBeUndefined();
    expect(sanitizeSettingsMenu(modelMenu({ kind: 'nope' as any }))).toBeUndefined();
    expect(sanitizeSettingsMenu(modelMenu({ backends: [] }))).toBeUndefined();
    expect(sanitizeSettingsMenu(modelMenu({ expiresAt: Number.NaN }))).toBeUndefined();
    const huge = sanitizeSettingsMenu(modelMenu({
      choices: Array.from({ length: 500 }, (_, index) => ({ value: `v-${index}`, label: `L${index}`.repeat(200) })),
    }))!;
    expect(huge.choices).toHaveLength(500);
    expect(huge.choices[0].label.length).toBeLessThanOrEqual(80);
    const duplicate = sanitizeSettingsMenu(modelMenu({
      choices: [{ value: 'same', label: 'One' }, { value: 'same', label: 'Two' }],
    }))!;
    expect(duplicate.choices).toHaveLength(1);
  });

  it('preserves complete opaque values without collapsing whitespace or truncating shared prefixes', () => {
    const prefix = 'p'.repeat(240);
    const a = `${prefix}  model-a`;
    const b = `${prefix}  model-b`;
    const menu = sanitizeSettingsMenu(modelMenu({ choices: [{ value: a, label: 'A' }, { value: b, label: 'B' }],
      configuredValue: a, effectiveValue: b, defaultValue: a }))!;
    expect(menu.choices.map(choice => choice.value)).toEqual([a, b]);
    expect(menu).toMatchObject({ configuredValue: a, effectiveValue: b, defaultValue: a });
    expect(sanitizeSettingsMenu(modelMenu({ snapshotId: 's'.repeat(101) }))).toBeUndefined();
    const invalid = sanitizeSettingsMenu(modelMenu({ choices: [
      { value: 'v'.repeat(513), label: 'Overlong' }, { value: 'bad\nvalue', label: 'Control' },
    ] }))!;
    expect(invalid.choices).toEqual([]);
  });

  it('reports bounded catalog omissions and does not split Unicode labels', () => {
    const menu = sanitizeSettingsMenu(modelMenu({ omittedChoices: 3, choices: Array.from({ length: 600 }, (_, index) => ({
      value: `model-${index}`, label: '\u{1f600}'.repeat(120),
    })) }))!;
    expect(menu.choices).toHaveLength(512);
    expect(menu.omittedChoices).toBe(91);
    expect(Array.from(menu.choices[0].label)).toHaveLength(80);
    expect(menu.choices[0].label).not.toContain('\ufffd');
  });
});

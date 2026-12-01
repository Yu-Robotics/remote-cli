import { AgyAcpStartupError } from '../../src/executor/agy/AgyAcpDiagnostics';
import { agyNativeSettingsError, AgySessionSettingsError } from '../../src/executor/agy/AgySessionSettings';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { SettingsAdmission } from '../../src/settings/SettingsAdmission';
import { AGY_FAILURE_RULES, knownSettingsFailure, settingsFailureReason } from '../../src/settings/SettingsFailure';
import { SettingsService, type SettingsCatalog, type SettingsDependencies, type SettingsState } from '../../src/settings/SettingsService';
import type { SettingsActionMessage, SettingsBackend, SettingsMenu } from '../../src/types/Settings';

const BACKENDS: SettingsBackend[] = ['claude', 'codex', 'opencode', 'kimi', 'zcode', 'pi', 'agy', 'dsh'];

function fixture(coordinator: SettingsBackend = 'agy') {
  let sequence = 0;
  const states = new Map<string, SettingsState>([['thread-a', {
    threadId: 'thread-a', threadName: 'thread-a', coordinatorBackend: coordinator, followsGlobal: true, revision: 'revision-a',
    configuredModels: {}, configuredEfforts: {}, delegationEnabled: true }]]);
  const catalog: SettingsCatalog = { choices: [{ value: 'model-a', label: 'Model A' }, { value: 'model-b', label: 'Model B' }],
    effectiveValue: 'model-a', effectiveSource: 'native', supportsReset: true };
  const admission = new SettingsAdmission();
  const dependencies: SettingsDependencies = {
    state: vi.fn(id => states.get(id)),
    backends: vi.fn(async () => BACKENDS.map(value => ({ value, label: value, installed: true }))),
    catalog: vi.fn(async () => catalog), busy: vi.fn(() => false), threads: vi.fn(() => [...states.keys()]),
    exclusive: (target, body) => admission.mutation(target, body),
    backend: vi.fn(async () => ({ success: true })), preference: vi.fn(async () => ({ success: true })),
    delegationSupported: vi.fn(() => true), delegation: vi.fn(async () => ({ success: true })),
  };
  const service = new SettingsService(dependencies);
  const action = (menu: SettingsMenu, fields: Partial<SettingsActionMessage> = {}): SettingsActionMessage => ({
    type: 'settings_action', messageId: `request-${++sequence}`, openId: 'owner-a', threadId: menu.threadId,
    snapshotId: menu.snapshotId, operation: 'apply', value: 'model-a', timestamp: 1, ...fields });
  return { service, dependencies, states, catalog, action };
}

describe('failed settings mutations never leave dead controls', () => {
  it('returns a fresh, working card after an explicit native rejection invalidated the snapshot', async () => {
    const f = fixture('codex');
    const menu = await f.service.open('model', 'thread-a', 'owner-a');
    vi.mocked(f.dependencies.preference).mockResolvedValueOnce({ success: false, error: 'Provider error' });
    const failed = await f.service.action(f.action(menu));
    expect(failed).toMatchObject({ success: false, invalidated: true, menu: { kind: 'model', threadId: 'thread-a' } });
    expect(failed.error).toContain('not confirmed');
    expect(failed.menu!.snapshotId).not.toBe(menu.snapshotId);
    // The retired snapshot is dead, so only the replacement may drive further clicks.
    expect((await f.service.action(f.action(menu))).error).toContain('stale');
    expect((await f.service.action(f.action(failed.menu!, { value: 'model-b' }))).success).toBe(true);
    expect(f.dependencies.preference).toHaveBeenCalledTimes(2);
  });

  it('retires the card when no replacement can be produced', async () => {
    const f = fixture('codex');
    const menu = await f.service.open('model', 'thread-a', 'owner-a');
    vi.mocked(f.dependencies.preference).mockImplementationOnce(async () => { f.states.delete('thread-a'); return { success: false }; });
    const failed = await f.service.action(f.action(menu));
    expect(failed).toMatchObject({ success: false, invalidated: true });
    expect(failed.menu).toBeUndefined();
  });

  it('flags a snapshot invalidated by a state change without opening a card for an unverified request', async () => {
    const f = fixture('codex');
    const menu = await f.service.open('model', 'thread-a', 'owner-a');
    f.states.get('thread-a')!.revision = 'revision-b';
    vi.mocked(f.dependencies.catalog).mockClear();
    const stale = await f.service.action(f.action(menu));
    expect(stale).toMatchObject({ success: false, invalidated: true });
    expect(stale.menu).toBeUndefined();
    const other = await f.service.open('model', 'thread-a', 'owner-a');
    vi.mocked(f.dependencies.catalog).mockClear();
    const foreign = await f.service.action({ ...f.action(other), openId: 'owner-b' });
    expect(foreign.menu).toBeUndefined();
    expect(f.dependencies.catalog).not.toHaveBeenCalled();
    expect(f.dependencies.preference).not.toHaveBeenCalled();
  });

  it('keeps a still-valid snapshot live after a rejection that never touched native state', async () => {
    const f = fixture('codex');
    f.catalog.choices[0].disabled = true;
    const menu = await f.service.open('model', 'thread-a', 'owner-a');
    const rejected = await f.service.action(f.action(menu));
    expect(rejected.success).toBe(false);
    expect(rejected.invalidated).toBeUndefined();
    expect(rejected.menu).toBeUndefined();
    const retry = await f.service.action(f.action(menu, { value: 'model-b' }));
    expect(retry.success).toBe(true);
  });

  it('retains the failure as the acknowledged result for lost-ACK retries', async () => {
    const f = fixture('codex');
    const menu = await f.service.open('model', 'thread-a', 'owner-a');
    vi.mocked(f.dependencies.preference).mockResolvedValueOnce({ success: false });
    const request = f.action(menu);
    const first = await f.service.action(request);
    expect(await f.service.action(request)).toBe(first);
    expect(f.dependencies.preference).toHaveBeenCalledTimes(1);
  });
});

describe('precise, privacy-safe AGY failure reasons', () => {
  it('distinguishes a post-persistence race from rollback', () => {
    const rule = AGY_FAILURE_RULES.find(rule => rule.message.includes('may already be saved'))!;
    expect(settingsFailureReason('agy', rule.message)).toContain('inspect the saved preference');
    expect(settingsFailureReason('agy', rule.message)).toContain('native confirmation is still pending');
  });
  it.each(AGY_FAILURE_RULES.map(rule => [rule.message, rule.reason]))('maps the thrown AGY error %# to its fixed reason', async (message, reason) => {
    const f = fixture();
    const menu = await f.service.open('model', 'thread-a', 'owner-a');
    vi.mocked(f.dependencies.preference).mockRejectedValueOnce(new Error(message));
    const failed = await f.service.action(f.action(menu));
    expect(failed).toMatchObject({ success: false, invalidated: true, error: reason });
  });

  it('maps an explicit AGY failure result and an ownership refusal without echoing their text', async () => {
    const f = fixture();
    const menu = await f.service.open('effort', 'thread-a', 'owner-a');
    vi.mocked(f.dependencies.preference).mockResolvedValueOnce({ success: false, error: 'Supported AGY efforts: auto, low, medium, high.' });
    expect((await f.service.action(f.action(menu))).error).toBe('Supported AGY efforts: auto, low, medium, high.');
    const fresh = await f.service.open('effort', 'thread-a', 'owner-a');
    vi.mocked(f.dependencies.preference).mockRejectedValueOnce(
      new Error('AGY allocation ownership is unconfirmed. Hint from /home/example/.agy/session-0123.'));
    const ownership = await f.service.action(f.action(fresh));
    expect(ownership.error).toContain('ownership of this thread is unconfirmed');
    expect(ownership.error).not.toContain('/home/example');
    expect(ownership.error).not.toContain('session-0123');
  });

  it('never forwards unrecognized AGY text such as paths, session identifiers or native output', async () => {
    const f = fixture();
    const secrets = ['/home/example/.agy/db', 'session-0123-4567', 'token=synthetic-value'];
    for (const attempt of [
      async () => { throw new Error(`Native failure at ${secrets[0]} for ${secrets[1]}`); },
      async () => ({ success: false, error: `Provider said ${secrets[2]}` }),
      // A recognized message with extra appended text is not an exact static message.
      async () => { throw new Error(`AGY is busy or destroyed. ${secrets[0]}`); },
    ]) {
      const menu = await f.service.open('model', 'thread-a', 'owner-a');
      vi.mocked(f.dependencies.preference).mockImplementationOnce(attempt as never);
      const failed = await f.service.action(f.action(menu));
      expect(failed.success).toBe(false);
      expect(failed.error).toContain('AGY did not confirm the setting');
      for (const secret of secrets) expect(failed.error).not.toContain(secret);
    }
  });

  it('applies AGY rules only to the AGY target and keeps the generic text for other backends', async () => {
    const f = fixture('codex');
    const menu = await f.service.open('model', 'thread-a', 'owner-a');
    vi.mocked(f.dependencies.preference).mockRejectedValueOnce(new Error('AGY is busy or destroyed.'));
    const failed = await f.service.action(f.action(menu));
    expect(failed.error).toContain('not confirmed');
    expect(failed.error).not.toContain('AGY');
    const agyTarget = await f.service.open('model', 'thread-a', 'owner-a', 'agy');
    vi.mocked(f.dependencies.preference).mockRejectedValueOnce(new Error('AGY is busy or destroyed.'));
    expect((await f.service.action(f.action(agyTarget))).error).toBe('AGY is busy or restarting. Retry when it is idle.');
    expect(knownSettingsFailure('codex', 'AGY is busy or destroyed.')).toBeUndefined();
    expect(knownSettingsFailure('agy', undefined)).toBeUndefined();
    expect(settingsFailureReason('claude', new Error('x'))).toContain('not confirmed');
  });

  it('keeps every recognized message in sync with the AGY source that owns it', () => {
    for (const rule of AGY_FAILURE_RULES) {
      const source = fs.readFileSync(path.join(__dirname, '..', '..', rule.source), 'utf8');
      expect(source, rule.message).toContain(rule.message);
    }
    expect(fs.readFileSync(path.join(__dirname, '..', '..', 'src/executor/AgyExecutor.ts'), 'utf8'))
      .toContain('AGY allocation ownership is unconfirmed.');
  });
});


it.each(['direct', 'startup', 'cleanup'])('preserves canonical native model diagnostics through the %s settings card boundary', async layer => {
  const f = fixture();
  const native = Object.assign(new Error('PRIVATE'), { code: -32602, rpcMessage: 'Unknown model ID: PRIVATE', data: 'PRIVATE' });
  const direct = agyNativeSettingsError('model', native);
  const startup = new AgyAcpStartupError('session-settings', direct);
  const error = layer === 'direct' ? direct : layer === 'startup' ? startup
    : new AgyAcpStartupError('startup', startup, new Error('ACP initial session setup timed out.'));
  const menu = await f.service.open('model', 'thread-a', 'owner-a');
  vi.mocked(f.dependencies.preference).mockRejectedValueOnce(error);
  const result = await f.service.action(f.action(menu));
  expect(result).toMatchObject({ success: false, invalidated: true, error: error.message });
  expect(result.error).toContain('reason=unknown-model, rpc=-32602');
  expect(result.error).not.toContain('PRIVATE');
  expect(settingsFailureReason('agy', error.message)).toBe(error.message);
  for (const malformed of [error.message + ' PRIVATE', error.message.replace('-32602', '-99999'),
    error.message.replace('reason=unknown-model', 'reason=PRIVATE'), 'PRIVATE' + error.message, error.message.repeat(20)]) {
    expect(knownSettingsFailure('agy', malformed)).toBeUndefined();
  }
  expect(knownSettingsFailure('codex', error.message)).toBeUndefined();
});
it.each(['model', 'thought_level', 'mode'] as const)('keeps non-model-removal explanations for %s exact and bounded', setting => {
  for (const reason of ['missing-control', 'invalid-effort', 'native-rejection', 'authentication-required', 'timeout', 'confirmation-mismatch', 'unknown'] as const) {
    const error = new AgySessionSettingsError(setting, reason);
    expect(settingsFailureReason('agy', error.message)).toBe(error.message);
    expect(error.message).not.toContain('explicitly reported');
    expect(error.message.length).toBeLessThan(1024);
  }
});

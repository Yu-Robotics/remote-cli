import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import http from 'http';
import { AgyHookRelay, installAgyScheduleHooks, readAgyScheduleTranscript } from '../../src/scheduling/agy/AgyHookRelay';
import { MAX_TRANSCRIPT, readTranscriptChunks } from '../../src/scheduling/agy/transcript';
import { AgyAcpStartupError } from '../../src/executor/agy/AgyAcpDiagnostics';
import { nativeBindings } from '../../src/native/NativeBindings';
import { openOutputFile } from '../../src/output/OutputSnapshots';
import { relayHook } from '../../src/scheduling/agy/hookClient';

vi.mock('../../src/delegation/OwnershipRuntime', async load => {
  const actual = await load<typeof import('../../src/delegation/OwnershipRuntime')>();
  const { syntheticOwnershipRuntime } = await import('../delegation/syntheticOwnershipRuntime');
  return syntheticOwnershipRuntime(actual);
});

describe('private AGY event relay and hook overlay', () => {
  let home: string; let relay: AgyHookRelay; let descriptor: { url: string; token: string };
  let target: string; let descriptorFile: string;
  const accept = vi.fn(() => ({ decision: 'allow' as const })); const fault = vi.fn();
  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agy-relay-')));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    target = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'synthetic-session', '.system_generated', 'logs', 'transcript_full.jsonl');
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, JSON.stringify({ step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Synthetic result' }) + '\n');
    relay = new AgyHookRelay(home, accept, fault); descriptor = await relay.start(); relay.bindSession('synthetic-session');
    descriptorFile = path.join(home, 'relay.json'); await fs.writeFile(descriptorFile, JSON.stringify(descriptor));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => { await relay.close(); vi.restoreAllMocks(); accept.mockClear(); fault.mockClear(); await fs.rm(home, { recursive: true, force: true }); });
  const payload = (locator: string, session = 'synthetic-session') => JSON.stringify({ conversationId: session, transcriptPath: locator });
  const diagnostics = () => vi.mocked(console.warn).mock.calls;
  const hookBody = (event: string, locator = target, session = 'synthetic-session') =>
    Buffer.from(JSON.stringify({ event, payload: JSON.parse(payload(locator, session)) }));
  const row = (step_index: number, content = 'Synthetic append') =>
    JSON.stringify({ step_index, source: 'MODEL', type: 'GENERIC', status: 'DONE', content }) + '\n';
  // Mutate only after the native read returned its bytes, never by racing a timer.
  const afterRead = (change: (call: number) => void) => {
    const native = nativeBindings(), read = native.readChunk;
    let calls = 0;
    return vi.spyOn(native, 'readChunk').mockImplementation((handle, offset, length) => {
      const bytes = read(handle, offset, length);
      change(++calls);
      return bytes;
    });
  };
  const deliver = async (chunks: readonly (Buffer | Error)[], socket = { destroyed: false }) => {
    const request = {
      method: 'POST', url: '/hook', headers: { authorization: `Bearer ${descriptor.token}` },
      destroy: vi.fn(),
      async *[Symbol.asyncIterator]() { for (const chunk of chunks) { if (chunk instanceof Error) throw chunk; yield chunk; } },
    };
    const response = {
      socket, status: 0, body: undefined as string | undefined,
      writeHead(status: number) { this.status = status; return this; },
      end(body?: string) { this.body = body; return this; },
    };
    await (relay as any).receive(request, response);
    return { request, response };
  };

  it('reads only on an authenticated callback and returns the actual decision', async () => {
    expect(accept).not.toHaveBeenCalled();
    expect(await relayHook(descriptorFile, 'PreToolUse', payload(target))).toEqual({ decision: 'allow' });
    expect(accept).toHaveBeenCalledWith('PreToolUse', expect.any(Object), [expect.objectContaining({ content: 'Synthetic result' })]);
    expect(fault).not.toHaveBeenCalled();
  });
  it('verifies a multi-chunk append on the pinned handle and accepts each serialized hook once', async () => {
    const original = row(0, 'x'.repeat(70000)), suffix = row(1, '\u20ac');
    await fs.writeFile(target, original);
    let queued: ReturnType<typeof deliver> | undefined;
    const reads = afterRead(call => {
      if (call !== 1) return;
      fsSync.appendFileSync(target, suffix);
      queued = deliver([hookBody('Stop')]);
    });
    expect((await deliver([hookBody('PostToolUse')])).response.status).toBe(200);
    expect((await queued)?.response.status).toBe(200);
    const first = reads.mock.calls.slice(0, 5);
    expect(first.map(([, offset]) => offset)).toEqual([0, 65536, 0, 65536, Buffer.byteLength(original)]);
    expect(new Set(first.map(([handle]) => handle)).size).toBe(1);
    expect(reads).toHaveBeenCalledTimes(7);
    const records = [JSON.parse(original), JSON.parse(suffix)];
    expect(accept).toHaveBeenCalledTimes(2);
    expect(accept).toHaveBeenNthCalledWith(1, 'PostToolUse', expect.any(Object), records);
    expect(accept).toHaveBeenNthCalledWith(2, 'Stop', expect.any(Object), records);
    expect(fault).not.toHaveBeenCalled(); expect(diagnostics()).toEqual([]);
  });
  it('accepts a separated append after a complete unterminated record', async () => {
    await fs.writeFile(target, row(0).trimEnd());
    afterRead(call => { if (call === 1) fsSync.appendFileSync(target, '\r\n' + row(1)); });
    expect((await deliver([hookBody('PostToolUse')])).response.status).toBe(200);
    expect(accept).toHaveBeenCalledOnce(); expect(fault).not.toHaveBeenCalled();
    expect(accept).toHaveBeenCalledWith('PostToolUse', expect.any(Object), [JSON.parse(row(0)), JSON.parse(row(1))]);
  });
  it.each(['same size', 'truncation', 'changed prefix', 'second growth', 'oversize'] as const)(
    'fences %s without accepting an unverified transcript', async mutation => {
      const original = row(0).replace('{', '{ ');
      await fs.writeFile(target, original);
      const reads = afterRead(call => {
        if (mutation === 'second growth' && call <= 2) fsSync.appendFileSync(target, row(call));
        if (call !== 1) return;
        // A whitespace-only change parses identically but must fail raw-prefix verification.
        const changed = original.replace('{ ', '{\t');
        if (mutation === 'same size') {
          fsSync.writeFileSync(target, changed);
          fsSync.utimesSync(target, 1000000000, 1000000000);
        }
        if (mutation === 'truncation') fsSync.truncateSync(target, original.length - 1);
        if (mutation === 'changed prefix') fsSync.writeFileSync(target, changed + row(1));
        if (mutation === 'oversize') fsSync.truncateSync(target, MAX_TRANSCRIPT + 1);
      });
      expect((await deliver([hookBody('PostToolUse')])).response.status).toBe(409);
      expect(reads).toHaveBeenCalledTimes(mutation === 'second growth' ? 3 : mutation === 'changed prefix' ? 2 : 1);
      expect(fault).toHaveBeenCalledOnce(); expect(accept).not.toHaveBeenCalled();
      expect(diagnostics()[0][1].code).toBe(mutation === 'oversize' ? 'transcript-limit-snapshot' : 'transcript-changed');
    });
  it.each([
    ['logs', 1], ['transcript_full.jsonl', 1], ['logs', 3], ['transcript_full.jsonl', 3],
  ] as const)('rejects a replaced %s after read %i during append verification', async (name, replaceAt) => {
    // Redirect just the anchored rewalk to a different real entry, even where an open directory cannot be renamed.
    const native = nativeBindings(), open = native.openOutputChild;
    const parent = name === 'logs' ? path.dirname(path.dirname(target)) : path.dirname(target);
    if (name === 'logs') await fs.mkdir(path.join(parent, 'replacement'));
    else await fs.writeFile(path.join(parent, 'replacement'), (await fs.readFile(target, 'utf8')) + row(1));
    let replaced = false;
    vi.spyOn(native, 'openOutputChild').mockImplementation((handle, component, directory) =>
      open(handle, replaced && component === name ? 'replacement' : component, directory));
    const reads = afterRead(call => {
      if (call === 1) fsSync.appendFileSync(target, row(1));
      if (call === replaceAt) replaced = true;
    });
    expect((await deliver([hookBody('PostToolUse')])).response.status).toBe(409);
    expect(diagnostics()[0][1].code).toBe('transcript-changed');
    expect(reads).toHaveBeenCalledTimes(replaceAt); expect(accept).not.toHaveBeenCalled(); expect(fault).toHaveBeenCalledOnce();
  });
  it('rejects an added hard link even when the file only grew', async () => {
    const reads = afterRead(call => {
      if (call === 1) {
        fsSync.appendFileSync(target, row(1));
        fsSync.linkSync(target, path.join(home, 'alias'));
      }
    });
    expect((await deliver([hookBody('PostToolUse')])).response.status).toBe(409);
    expect(diagnostics()[0][1].code).toBe('transcript-changed');
    expect(reads).toHaveBeenCalledOnce(); expect(accept).not.toHaveBeenCalled(); expect(fault).toHaveBeenCalledOnce();
  });
  it.each(['partial original', 'malformed original', 'duplicate suffix', 'malformed suffix'] as const)(
    'does not recover a parser error for %s', async kind => {
      if (kind === 'partial original') await fs.writeFile(target, row(0).slice(0, -2));
      if (kind === 'malformed original') await fs.writeFile(target, '{\n');
      const reads = afterRead(call => {
        if (call === 1) fsSync.appendFileSync(target, kind === 'partial original' ? '}\n' + row(1)
          : kind === 'duplicate suffix' ? row(0) : kind === 'malformed suffix' ? '{\n' : row(1));
      });
      expect((await deliver([hookBody('PostToolUse')])).response.status).toBe(409);
      expect(reads).toHaveBeenCalledTimes(kind === 'malformed original' ? 1 : 3);
      expect(accept).not.toHaveBeenCalled(); expect(fault).toHaveBeenCalledOnce();
    });
  it('does not replay the decision when the callback throws a snapshot-like error after verified growth', async () => {
    const reads = afterRead(call => { if (call === 1) fsSync.appendFileSync(target, row(1)); });
    accept.mockImplementationOnce(() => { throw new Error('Output changed during snapshot.'); });
    expect((await deliver([hookBody('PostToolUse')])).response.status).toBe(409);
    expect(reads).toHaveBeenCalledTimes(3); expect(accept).toHaveBeenCalledOnce(); expect(fault).toHaveBeenCalledOnce();
    expect(diagnostics()[0][1].code).toBe('accept-callback-failed');
  });
  it.each([1, 2, 3])('never accepts a closing relay after read %i', async closeAt => {
    let closing: Promise<void> | undefined;
    const reads = afterRead(call => {
      if (call === 1) fsSync.appendFileSync(target, row(1));
      if (call === closeAt) closing = relay.close();
    });
    expect((await deliver([hookBody('PostToolUse')])).response.status).toBe(409);
    await closing;
    expect(reads).toHaveBeenCalledTimes(closeAt); expect(accept).not.toHaveBeenCalled(); expect(fault).toHaveBeenCalledOnce();
  });
  it('does not deliver the verified transcript to a disconnected hook', async () => {
    const socket = { destroyed: false };
    const native = nativeBindings(), close = native.close;
    const reads = afterRead(call => { if (call === 1) fsSync.appendFileSync(target, row(1)); });
    vi.spyOn(native, 'close').mockImplementation(handle => {
      close(handle);
      if (handle === reads.mock.calls[0]?.[0]) socket.destroyed = true;
    });
    expect((await deliver([hookBody('PostToolUse')], socket)).response.status).toBe(409);
    expect(socket.destroyed).toBe(true);
    expect(reads).toHaveBeenCalledTimes(3); expect(accept).not.toHaveBeenCalled(); expect(fault).toHaveBeenCalledOnce();
  });
  it.each(['checkpoint', 'terminal', 'cold', 'output'] as const)('keeps %s reads strict on identical growth', async reader => {
    const records = [JSON.parse(await fs.readFile(target, 'utf8')), JSON.parse(row(1))];
    const reads = afterRead(call => { if (call === 1) fsSync.appendFileSync(target, row(1)); });
    if (reader === 'terminal') await expect(relay.confirmsTerminal(records)).resolves.toBe(false);
    else if (reader === 'output') {
      const file = openOutputFile(target);
      try { await expect(readTranscriptChunks(file.chunks())).rejects.toThrow('Output changed during snapshot.'); }
      finally { file.close(); }
    } else {
      const result = reader === 'checkpoint' ? relay.readCheckpointTranscript() : readAgyScheduleTranscript(home, 'synthetic-session');
      await expect(result).rejects.toThrow('Output changed during snapshot.');
    }
    expect(reads).toHaveBeenCalledOnce(); expect(accept).not.toHaveBeenCalled(); expect(fault).not.toHaveBeenCalled();
  });
  it('requires the exact transcript observed at the terminal for clean host retirement', async () => {
    const records = [JSON.parse(await fs.readFile(target, 'utf8'))];
    await expect(relay.confirmsTerminal(records)).resolves.toBe(true);
    await fs.appendFile(target, JSON.stringify({ ...records[0], step_index: 1 }) + '\n');
    await expect(relay.confirmsTerminal(records)).resolves.toBe(false);
    await fs.unlink(target);
    await expect(relay.confirmsTerminal(records)).resolves.toBe(false);
  });
  it('rejects an unauthenticated caller without reading a transcript or fencing the owner', async () => {
    const status = await new Promise(resolve => {
      const request = http.request(descriptor.url, { method: 'POST' }, response => { response.resume(); resolve(response.statusCode); });
      request.end('{}');
    });
    expect(status).toBe(403); expect(accept).not.toHaveBeenCalled(); expect(fault).not.toHaveBeenCalled();
    expect(diagnostics()).toEqual([]);
  });
  it('refuses cross-session/outside locators and returns deny on relay errors', async () => {
    expect(await relayHook(descriptorFile, 'PreInvocation', payload(target, 'other-session'))).toEqual({ terminationBehavior: 'terminate' });
    expect(await relayHook(descriptorFile, 'PreToolUse', payload(descriptorFile))).toMatchObject({ decision: 'deny' });
    expect(fault).toHaveBeenCalledTimes(2); expect(accept).not.toHaveBeenCalled();
    expect(diagnostics().at(-1)?.[1]).toMatchObject({ stage: 'transcript-read', code: 'transcript-location' });
    expect(() => relay.bindSession('other')).toThrow('rebound');
  });
  it('accepts absent and empty history only for an unprompted worker with an empty saved prefix', async () => {
    await fs.unlink(target);
    await expect(relay.readCheckpointTranscript()).rejects.toThrow();
    await expect(relay.readCheckpointTranscript('synthetic-session', true)).resolves.toEqual([]);
    await fs.writeFile(target, '');
    await expect(relay.readCheckpointTranscript()).rejects.toThrow();
    expect(() => openOutputFile(target)).toThrow();
    await expect(relay.readCheckpointTranscript('synthetic-session', true)).resolves.toEqual([]);
    await fs.writeFile(target, 'invalid');
    await expect(relay.readCheckpointTranscript('synthetic-session', true)).rejects.toThrow();
    expect(accept).not.toHaveBeenCalled();
  });

  it('rejects a redirected ancestor even when a new worker has no transcript yet', async () => {
    const parent = path.dirname(target);
    const held = path.join(home, 'held');
    await fs.rename(parent, held);
    await fs.unlink(path.join(held, path.basename(target)));
    try { await fs.symlink(held, parent, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) {
      if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
      throw error;
    }
    await expect(relay.readCheckpointTranscript('synthetic-session', true)).rejects.toThrow('symlink');
    expect(accept).not.toHaveBeenCalled();
  });

  it('refuses a second link to an empty worker transcript', async () => {
    await fs.writeFile(target, '');
    await fs.link(target, path.join(home, 'other-link'));
    await expect(relay.readCheckpointTranscript('synthetic-session', true)).rejects.toThrow();
    expect(accept).not.toHaveBeenCalled();
  });

  it('rejects a symlink locator even to another synthetic file inside its HOME', async () => {
    await fs.unlink(target);
    try { await fs.symlink(descriptorFile, target); }
    catch (error) {
      // Windows without Developer Mode can deny symlink creation. Ordinary
      // canonical path/size/auth tests above still run on that platform.
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return;
      throw error;
    }
    await expect(relay.readCheckpointTranscript('synthetic-session', true)).rejects.toThrow();
    expect(await relayHook(descriptorFile, 'PreInvocation', payload(target))).toEqual({ terminationBehavior: 'terminate' });
    expect(fault).toHaveBeenCalledOnce(); expect(accept).not.toHaveBeenCalled();
  });
  it('reads long histories through the live relay, checkpoint and cold readers without relaxing output limits', async () => {
    const row = JSON.parse(await fs.readFile(target, 'utf8'));
    for (let i = 1; i <= 21; i++) {
      await fs.appendFile(target, JSON.stringify({ ...row, step_index: i, content: 'x'.repeat(1024 * 1024) }) + '\n');
      if (i === 8) {
        expect(await relayHook(descriptorFile, 'PostToolUse', payload(target))).toEqual({ decision: 'allow' });
        expect(accept.mock.calls[0].at(2)).toHaveLength(9);
      }
    }
    expect(() => openOutputFile(target)).toThrow('limit');
    expect(await relay.readCheckpointTranscript()).toHaveLength(22);
    expect((await readAgyScheduleTranscript(home, 'synthetic-session')).at(-1)?.step_index).toBe(21);
    await fs.appendFile(target, JSON.stringify(row));
    await expect(relay.readCheckpointTranscript()).rejects.toThrow('schema');
    expect(fault).not.toHaveBeenCalled();
  }, 30000);
  it('preserves split UTF-8, CRLF and an unterminated last line and awaits final handle verification', async () => {
    const row = { ...JSON.parse(await fs.readFile(target, 'utf8')), content: '\u20ac' };
    async function* chunks(changed: boolean) {
      for (const byte of Buffer.from('\r\n' + JSON.stringify(row))) yield Buffer.from([byte]);
      if (changed) throw new Error('Changed snapshot');
    }
    await expect(readTranscriptChunks(chunks(false))).resolves.toEqual([row]);
    await expect(readTranscriptChunks(chunks(true))).rejects.toThrow('Changed snapshot');
  });
  it('fails on oversized or partially written native transcript rather than guessing a terminal', async () => {
    await fs.writeFile(target, '{"step_index":');
    await relayHook(descriptorFile, 'Stop', payload(target)); expect(fault).toHaveBeenCalledOnce();
    await fs.truncate(target, 8 * 1024 * 1024 + 1);
    await relayHook(descriptorFile, 'Stop', payload(target)); expect(fault).toHaveBeenCalledTimes(2);
    expect(fault).toHaveBeenLastCalledWith(expect.stringContaining('8 MiB record'));
    expect(diagnostics().map(([, detail]) => detail)).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'transcript-read', status: 409, event: 'Stop', code: 'transcript-json' }),
      expect.objectContaining({ stage: 'transcript-read', status: 409, event: 'Stop', code: 'transcript-limit-record' }),
    ]));
    await fs.truncate(target, MAX_TRANSCRIPT + 1);
    await relayHook(descriptorFile, 'Stop', payload(target));
    expect(diagnostics().at(-1)?.[1]).toMatchObject({ stage: 'transcript-read', code: 'transcript-limit-snapshot' });
    const error = await relay.readCheckpointTranscript().catch(reason => reason);
    expect(new AgyAcpStartupError('session-load', error).message).toBe('AGY transcript exceeds the 64 MiB snapshot limit.');
    expect(accept).not.toHaveBeenCalled();
  });
  it('merges user hook groups and restores their exact text without overwriting concurrent edits', async () => {
    const config = path.join(home, '.gemini', 'config', 'hooks.json');
    await fs.mkdir(path.dirname(config), { recursive: true });
    const original = '{\n "user-hooks": {"enabled": true, "Stop": []}\n}\n'; await fs.writeFile(config, original);
    const restore = await installAgyScheduleHooks(home, descriptor);
    const installed = await fs.readFile(config, 'utf8');
    const groups = JSON.parse(installed); expect(groups['user-hooks']).toEqual(JSON.parse(original)['user-hooks']);
    expect(groups['remote-cli-native-schedule'].PreToolUse[0].matcher).toBe('.*');
    expect(installed).not.toContain(descriptor.token);
    await restore(); expect(await fs.readFile(config, 'utf8')).toBe(original);
    const edited = await installAgyScheduleHooks(home, descriptor);
    const withEdit = JSON.parse(await fs.readFile(config, 'utf8')); withEdit['new-user-group'] = { enabled: false };
    await fs.writeFile(config, JSON.stringify(withEdit)); await edited();
    expect(JSON.parse(await fs.readFile(config, 'utf8'))).toEqual({ ...JSON.parse(original), 'new-user-group': { enabled: false } });
  });
  it('detaches private HOME config links and restores them without changing the shared target', async () => {
    const shared = path.join(home, 'synthetic-shared-config'); await fs.mkdir(shared);
    await fs.writeFile(path.join(shared, 'hooks.json'), '{}');
    try { await fs.symlink(shared, path.join(home, '.gemini', 'config'), 'dir'); }
    catch (error) { if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return; throw error; }
    const restore = await installAgyScheduleHooks(home, descriptor);
    expect((await fs.lstat(path.join(home, '.gemini', 'config'))).isSymbolicLink()).toBe(false);
    await restore();
    expect((await fs.lstat(path.join(home, '.gemini', 'config'))).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(path.join(shared, 'hooks.json'), 'utf8')).toBe('{}');
  });
  it('refuses non-loopback descriptors and returns supported failure decisions without a network call', async () => {
    await fs.writeFile(descriptorFile, JSON.stringify({ ...descriptor, url: 'https://example.com/hook' }));
    expect(await relayHook(descriptorFile, 'PreToolUse', '{}')).toMatchObject({ decision: 'deny' });
    expect(await relayHook(descriptorFile, 'PreInvocation', '{}')).toEqual({ terminationBehavior: 'terminate' });
    expect(await relayHook(descriptorFile, 'Stop', '{}')).toEqual({});
  });
  it('keeps successful authenticated hooks silent while returning the original decision', async () => {
    const { response } = await deliver([hookBody('PreToolUse')]);
    expect(response).toMatchObject({ status: 200, body: JSON.stringify({ decision: 'allow' }) });
    expect(accept).toHaveBeenCalledOnce(); expect(fault).not.toHaveBeenCalled(); expect(diagnostics()).toEqual([]);
  });
  it.each([
    ['request read arbitrary code', [Object.assign(new Error('private-message-sentinel'), {
      code: 'SECRET_CODE_sentinel', path: path.join(os.tmpdir(), 'private-path'), name: 'SecretName' })], 'request-read', undefined, 'request-read-failed'],
    ['JSON parsing', [Buffer.from('{"event":"PreToolUse","secret":"private-body-sentinel"')], 'json-parse', undefined, 'invalid-json'],
    ['envelope validation with unknown event', [Buffer.from(JSON.stringify({ event: 'SecretEvent-sentinel',
      payload: { conversationId: 'synthetic-session' } }))], 'envelope-validation', undefined, 'invalid-envelope'],
    ['envelope validation with known event', [Buffer.from(JSON.stringify({ event: 'PreToolUse',
      payload: { conversationId: 'private-session-sentinel' } }))], 'envelope-validation', 'PreToolUse', 'invalid-envelope'],
    ['body overflow', [Buffer.alloc(256 * 1024 + 1, 0x78)], 'body-overflow', undefined, 'body-limit'],
  ] as const)('diagnoses authenticated %s without leaking request or error data', async (_name, chunks, stage, event, code) => {
    const { request, response } = await deliver(chunks);
    expect(response.status).toBe(stage === 'body-overflow' ? 413 : 409);
    expect(fault).toHaveBeenCalledOnce();
    if (stage === 'body-overflow') { expect(fault.mock.calls[0]).toEqual([]); expect(request.destroy).toHaveBeenCalledOnce(); }
    else expect(fault).toHaveBeenLastCalledWith(undefined);
    expect(diagnostics()).toEqual([['[AgyHookRelay] Authenticated hook failure',
      { stage, status: response.status, ...(event ? { event } : {}), code }]]);
    expect(JSON.stringify(diagnostics())).not.toMatch(/private-|SecretEvent|SECRET_CODE|SecretName/);
  });
  it('keeps allowlisted request-read codes while redacting other error fields', async () => {
    const hostile = Object.assign(new Error('private-read-message'), { code: 'EACCES', path: target });
    await deliver([hostile]);
    expect(diagnostics()).toEqual([['[AgyHookRelay] Authenticated hook failure',
      { stage: 'request-read', status: 409, code: 'EACCES' }]]);
    expect(JSON.stringify(diagnostics())).not.toMatch(/private-read-message|transcript_full/);
  });
  it('deduplicates identical authenticated failure diagnostics', async () => {
    const invalid = Buffer.from('{');
    await deliver([invalid]); await deliver([invalid]);
    expect(fault).toHaveBeenCalledTimes(2);
    expect(diagnostics()).toHaveLength(1);
    expect(diagnostics()[0][1]).toMatchObject({ stage: 'json-parse', status: 409, code: 'invalid-json' });
  });
  it('keeps authenticated failure fencing and response behavior if local logging throws', async () => {
    vi.mocked(console.warn).mockImplementationOnce(() => { throw new Error('Synthetic logger failure'); });
    const result = await deliver([Buffer.from('{')]);
    expect(result.response.status).toBe(409);
    expect(fault).toHaveBeenCalledOnce();
    expect(fault).toHaveBeenLastCalledWith(undefined);
  });
  it('classifies transcript read failures using static codes without logging path or transcript content', async () => {
    await fs.unlink(target);
    let result = await deliver([hookBody('PreToolUse')]);
    expect(result.response.status).toBe(409);
    expect(fault).toHaveBeenLastCalledWith(undefined);
    expect(diagnostics().at(-1)?.[1]).toEqual({ stage: 'transcript-read', status: 409, event: 'PreToolUse', code: 'ENOENT' });
    expect(JSON.stringify(diagnostics())).not.toContain(home);

    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, JSON.stringify({ step_index: 'private-schema-sentinel', source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'private-transcript-sentinel' }) + '\n');
    result = await deliver([hookBody('PreInvocation')]);
    expect(result.response.status).toBe(409);
    expect(fault).toHaveBeenCalledTimes(2);
    expect(diagnostics().at(-1)?.[1]).toEqual({ stage: 'transcript-read', status: 409, event: 'PreInvocation', code: 'invalid-transcript' });
    expect(JSON.stringify(diagnostics())).not.toMatch(/private-schema|private-transcript|synthetic-session|transcript_full/);
  });
  it('classifies accept-callback and response-encoding failures while preserving 409 and fence calls', async () => {
    accept.mockImplementationOnce(() => { throw Object.assign(new Error('private-accept-message'), {
      code: 'ARBITRARY_CODE', path: target, name: 'PrivateName' }); });
    let result = await deliver([hookBody('PreInvocation')]);
    expect(result.response.status).toBe(409);
    expect(fault).toHaveBeenCalledTimes(1); expect(fault).toHaveBeenLastCalledWith(undefined);
    expect(diagnostics()).toEqual([['[AgyHookRelay] Authenticated hook failure',
      { stage: 'accept-callback', status: 409, event: 'PreInvocation', code: 'accept-callback-failed' }]]);
    expect(JSON.stringify(diagnostics())).not.toMatch(/private-accept|ARBITRARY_CODE|PrivateName|transcript_full/);

    accept.mockImplementationOnce(() => { const circular: any = { decision: 'allow' }; circular.self = circular; return circular; });
    result = await deliver([hookBody('PostToolUse')]);
    expect(result.response.status).toBe(409);
    expect(fault).toHaveBeenCalledTimes(2); expect(fault).toHaveBeenLastCalledWith(undefined);
    expect(diagnostics().at(-1)?.[1]).toEqual({ stage: 'response-encode', status: 409, event: 'PostToolUse', code: 'response-encode-failed' });
    expect(result.response.body).toBeUndefined();
  });
  it('distinguishes a changing snapshot from invalid JSON without inspecting exception getters', async () => {
    const get = vi.fn(() => { throw new Error('Private diagnostic getter'); });
    vi.spyOn(relay as any, 'read')
      .mockRejectedValueOnce(new Error('Output changed during snapshot.'))
      .mockRejectedValueOnce(Object.defineProperty({}, 'code', { get }));
    await deliver([hookBody('PostToolUse')]);
    await deliver([hookBody('PostToolUse')]);
    expect(get).not.toHaveBeenCalled();
    expect(diagnostics().map(([, detail]) => detail.code)).toEqual(['transcript-changed', 'transcript-read-failed']);
    expect(fault).toHaveBeenCalledTimes(2);
    expect(accept).not.toHaveBeenCalled();
  });
});

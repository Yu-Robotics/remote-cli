import { imageSamples } from '../fixtures/imageSamples';
import { applySettingsSelection } from '../../src/settings/SettingsSelection';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { KimiExecutor } from '../../src/executor/KimiExecutor';
import { OpenCodeExecutor } from '../../src/executor/OpenCodeExecutor';
import { ZCodeExecutor } from '../../src/executor/ZCodeExecutor';
import { DshExecutor } from '../../src/executor/DshExecutor';
import type { AcpEventCallbacks, AcpTransport } from '../../src/executor/acp/AcpClient';
import type { AcpContentBlock, AcpSessionResult } from '../../src/executor/acp/AcpTypes';
import { withKimiModes } from './kimiAcpFixture';

const isolation = vi.hoisted(() => ({ home: '' }));
vi.mock('os', async load => {
  const actual = await load<typeof import('os')>();
  const homedir = () => isolation.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

class FakeTransport implements AcpTransport {
  lifecycle: object | undefined = {};
  sessionLifecycle = () => this.lifecycle;
  initialize = vi.fn().mockResolvedValue({});
  newSession = vi.fn(async (): Promise<AcpSessionResult> => ({ sessionId: 'output-session', configOptions: [] }));
  loadSession = vi.fn(async (): Promise<AcpSessionResult> => ({ configOptions: [] }));
  prompt = vi.fn(async (_id: string, _blocks: AcpContentBlock[]) => ({ stopReason: 'end_turn' }));
  setConfigOption = vi.fn().mockResolvedValue({ configOptions: [] });
  deleteSession = vi.fn().mockResolvedValue(undefined);
  sendCancel = vi.fn();
  destroy = vi.fn();
  waitForExit = vi.fn().mockResolvedValue(undefined);
}

describe.each([
  ['Kimi', KimiExecutor], ['OpenCode', OpenCodeExecutor], ['ZCode', ZCodeExecutor],
  ['DSH', DshExecutor],
] as const)('%s thought isolation', (_backend, Executor) => {
  let directory: string;
  let executor: KimiExecutor | OpenCodeExecutor | ZCodeExecutor | DshExecutor;
  let callbacks: AcpEventCallbacks;
  let transport: FakeTransport;

  const create = (delegationWorker = false) => new Executor(new DirectoryGuard([directory]), {
    initialWorkingDirectory: directory, threadId: 'output-test', autoApprove: false,
    delegationWorker,
    sessionBaseDir: path.join(directory, 'sessions'),
    clientFactory: next => { callbacks = next; return _backend === 'Kimi' ? withKimiModes(transport) : transport; },
    // Kimi listing refreshes its native managed catalog; this shared fixture
    // must never start a local server or reach an authenticated provider.
    ...(_backend === 'Kimi' ? { modelCatalogQuery: vi.fn(async () => [{ id: 'previous-model', displayName: 'Previous model' }]) } : {}),
  });

  beforeEach(async () => {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'remote-cli-acp-output-')));
    isolation.home = directory;
    vi.stubEnv('HOME', directory); vi.stubEnv('USERPROFILE', directory);
    vi.spyOn(os, 'homedir').mockReturnValue(directory);
    transport = new FakeTransport();
    callbacks = {};
    executor = create();
  });

  afterEach(async () => {
    await executor.destroy();
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('corrects legacy PNG labels without changing JPEG input bytes', async () => {
    transport.initialize.mockResolvedValue({ agentCapabilities: { promptCapabilities: { image: true } } });
    const data = imageSamples['image/jpeg'];
    const attachment = { type: 'image' as const, data, mimeType: 'image/png' };
    expect((await executor.execute('inspect', { attachments: [attachment] })).success).toBe(true);
    expect(transport.prompt).toHaveBeenCalledWith(expect.any(String), [
      { type: 'text', text: 'inspect' }, { type: 'image', data, mimeType: 'image/jpeg' },
    ]);
    expect(attachment.mimeType).toBe('image/png');
  });

  it('normalizes queued attachments at dispatch without mutating their saved labels', async () => {
    transport.initialize.mockResolvedValue({ agentCapabilities: { promptCapabilities: { image: true } } });
    let finish!: (result: { stopReason: string }) => void;
    transport.prompt.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = executor.execute('first');
    await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(1));
    const attachments = [
      { type: 'image' as const, data: imageSamples['image/png'], mimeType: 'image/png' },
      { type: 'image' as const, data: imageSamples['image/jpeg'], mimeType: 'image/png' },
    ];
    const queued = executor.execute('queued', { attachments });
    expect(transport.prompt).toHaveBeenCalledTimes(1);
    finish({ stopReason: 'end_turn' });
    expect((await first).success).toBe(true);
    expect((await queued).success).toBe(true);
    expect(transport.prompt.mock.calls[1][1]).toEqual([
      { type: 'text', text: 'queued' }, attachments[0], { ...attachments[1], mimeType: 'image/jpeg' },
    ]);
    expect(attachments[1].mimeType).toBe('image/png');
  });

  it('rejects invalid images before dispatch and keeps the healthy host for the next turn', async () => {
    expect((await executor.execute('first')).success).toBe(true);
    transport.prompt.mockClear();
    const destroyed = transport.destroy.mock.calls.length;
    const session = executor.getSessionId();
    for (const data of ['', '!!!!', 'AA=A', imageSamples['image/png'] + '\n', Buffer.from('unknown').toString('base64')]) {
      expect(await executor.execute('never send text alone', { attachments: [{ type: 'image', data, mimeType: 'image/png' }] }))
        .toMatchObject({ success: false, error: expect.stringContaining('Invalid image attachment') });
    }
    expect(transport.prompt).not.toHaveBeenCalled();
    expect(transport.destroy).toHaveBeenCalledTimes(destroyed);
    expect((await executor.execute('next')).success).toBe(true);
    expect(executor.getSessionId()).toBe(session);
    expect(transport.prompt).toHaveBeenCalledTimes(1);
  });

  it('confirms native-default controls and fences mismatched live confirmation without erasing history', async () => {
    const selected: Record<string, string> = { mode: 'default', model: 'native-default', thinking: 'high', effort: 'high', thought: 'high', reasoning_effort: 'high' };
    const options = () => Object.entries(selected).map(([id, currentValue]) => ({ id, name: id, type: 'select' as const,
      currentValue, options: [{ value: id === 'mode' ? 'default' : id === 'model' ? 'candidate' : 'high', name: 'Available' }] }));
    transport.newSession.mockImplementation(async () => ({ sessionId: 'control-session', configOptions: options() }));
    transport.setConfigOption.mockImplementation(async (_id: string, key: string, value: string) => {
      if (value === 'obsolete') throw new Error('Synthetic rejected old model');
      selected[key] = value; return { configOptions: options() };
    });
    // Kimi may use a shared catalog from another test; install this exact test's catalog.
    if (_backend === 'Kimi') {
      await executor.destroy();
      executor = new KimiExecutor(new DirectoryGuard([directory]), { initialWorkingDirectory: directory,
        threadId: 'control-fixture', sessionBaseDir: path.join(directory, 'sessions'), autoApprove: false,
        clientFactory: next => { callbacks = next; return transport; }, modelCatalogQuery: async () => [{ id: 'candidate', displayName: 'Candidate' }] });
      (executor as any).discoveredCatalog = [{ id: 'candidate', displayName: 'Candidate' }];
    }
    const result = await applySettingsSelection(executor, _backend === 'OpenCode' ? 'opencode' : _backend.toLowerCase() as any,
      'model', 'candidate', {}, true, () => executor.setModel('candidate'));
    expect(result.success).toBe(true);
    expect(transport.setConfigOption.mock.calls.some(([, , value]) => value === 'obsolete')).toBe(false);
    expect(transport.prompt).not.toHaveBeenCalled();
    selected.model = 'unexpected';
    callbacks.onConfigOptions?.(options());
    await expect(executor.verifySettingsSelection('candidate', undefined)).rejects.toThrow('mismatched');
    executor.fenceSettings();
    expect(() => executor.checkHostScheduleSession(executor.getSessionId()!)).toThrow();
    const pointer = (executor as any).sessionFilePath;
    const before = await fs.readFile(pointer);
    await expect(executor.execute('not submitted')).rejects.toThrow('settings are unconfirmed');
    expect(await fs.readFile(pointer)).toEqual(before);
  });

  async function settingsHost() {
    await executor.destroy();
    const selected: Record<string, string> = { model: 'candidate', mode: 'default', thinking: 'high', effort: 'high', thought: 'high', reasoning_effort: 'high' };
    const auto = _backend === 'Kimi' ? 'on' : _backend === 'OpenCode' ? 'default' : _backend === 'ZCode' ? 'max' : '';
    const options = () => Object.entries(selected).map(([id, currentValue]) => ({ id, name: id, type: 'select' as const,
      currentValue, options: (id === 'model' ? ['candidate'] : id === 'mode' ? ['default'] : ['high', auto]).map(value => ({ value, name: value })) }));
    transport.newSession.mockImplementation(async () => ({ sessionId: 'control-session', configOptions: options() }));
    transport.loadSession.mockImplementation(async () => ({ sessionId: 'control-session', configOptions: options() }));
    transport.setConfigOption.mockImplementation(async (_id: string, key: string, value: string) => {
      selected[key] = value; return { configOptions: options() };
    });
    executor = new Executor(new DirectoryGuard([directory]), { initialWorkingDirectory: directory,
      threadId: 'settings-control', sessionBaseDir: path.join(directory, 'sessions'), autoApprove: false,
      clientFactory: next => { callbacks = next; return transport; },
      ...(_backend === 'Kimi' ? { modelCatalogQuery: async () => [{ id: 'candidate', displayName: 'Candidate' }] } : {}) });
    return { selected, options };
  }

  it.each(['exit', 'replacement', 'lifecycle', 'missing-reply', 'mismatch'] as const)('rejects %s after the final settings mutation', async defect => {
    const { selected, options } = await settingsHost();
    expect((await executor.setEffort('high')).success).toBe(true);
    const raw = executor as any, original = raw.client;
    if (defect === 'exit') transport.lifecycle = undefined;
    if (defect === 'replacement') raw.client = new FakeTransport();
    if (defect === 'lifecycle') transport.lifecycle = {};
    if (defect === 'missing-reply') {
      transport.setConfigOption.mockImplementation(async (_id: string, key: string) => key === 'mode' ? { configOptions: options() } : {});
      await executor.setEffort('high');
    }
    if (defect === 'mismatch') { selected.model = 'unexpected'; callbacks.onConfigOptions?.(options()); }
    await expect(executor.verifySettingsSelection('candidate', 'high')).rejects.toThrow('unavailable or mismatched');
    raw.client = original;
  });

  it.each(['pending-reply', 'before-approval', 'after-approval'] as const)(
    'does not adopt an unrelated lifecycle change during %s', async boundary => {
      await settingsHost();
      await executor.setEffort('high');
      if (boundary === 'pending-reply') {
        const mutate = transport.setConfigOption.getMockImplementation()!;
        transport.setConfigOption.mockImplementation(async (id: string, key: string, value: string) => {
          transport.lifecycle = {};
          const response = await mutate(id, key, value);
          // Simulate cancellation/replacement while the correlated reply is pending.
          transport.lifecycle = {};
          return response;
        });
      } else {
        const raw = executor as any;
        const approval = raw.applyApprovalMode.bind(executor);
        vi.spyOn(raw, 'applyApprovalMode').mockImplementation(async (...args) => {
          if (boundary === 'before-approval') transport.lifecycle = {};
          await approval(...args);
          if (boundary === 'after-approval') transport.lifecycle = {};
        });
      }
      await executor.setEffort('high');
      await expect(executor.verifySettingsSelection('candidate', 'high')).rejects.toThrow('unavailable or mismatched');
    });

  it('requires an advertised and confirmed auto/default effort value', async () => {
    const { options } = await settingsHost();
    await executor.setEffort('high');
    const mutate = transport.setConfigOption.getMockImplementation()!;
    transport.setConfigOption.mockImplementation(async (_id: string, key: string, value: string) => key === 'mode'
      ? mutate(_id, key, value) : { configOptions: options() });
    await executor.setEffort('auto');
    await expect(executor.verifySettingsSelection('candidate', undefined, undefined, true)).rejects.toThrow();
    transport.setConfigOption.mockImplementation(mutate);
    await executor.setEffort('auto');
    await expect(executor.verifySettingsSelection('candidate', undefined, undefined, true)).resolves.toBeUndefined();
  });

  if (_backend === 'Kimi') it('confirms a controlled reload on the exact saved Kimi session', async () => {
    await settingsHost(); await executor.setEffort('high'); await executor.listModels();
    const before = await fs.readFile((executor as any).sessionFilePath);
    const allocations = transport.newSession.mock.calls.length;
    expect((await executor.setModel('candidate')).success).toBe(true);
    expect(transport.loadSession).toHaveBeenCalledWith('control-session', directory);
    expect(transport.newSession).toHaveBeenCalledTimes(allocations);
    await expect(executor.verifySettingsSelection('candidate', 'high')).resolves.toBeUndefined();
    expect(await fs.readFile((executor as any).sessionFilePath)).toEqual(before);
  });

  it('confirms native auto even when the selectable list omits the default', async () => {
    const { options } = await settingsHost(); await executor.setEffort('high');
    callbacks.onConfigOptions?.(options().map(option => option.id === 'model' || option.id === 'mode'
      ? option : { ...option, options: [{ value: 'high', name: 'High' }] }));
    transport.setConfigOption.mockClear();
    expect(await executor.setEffort('auto')).toMatchObject({ success: true });
    expect(transport.setConfigOption).toHaveBeenCalled();
    await expect(executor.verifySettingsSelection('candidate', undefined, undefined, true)).resolves.toBeUndefined();
  });

  it('keeps a healthy host usable after a known no-RPC effort refusal', async () => {
    await settingsHost(); await executor.setEffort('high'); transport.setConfigOption.mockClear();
    const result = await applySettingsSelection(executor, _backend.toLowerCase() as any, 'effort', 'invalid', {}, false,
      () => executor.setEffort('invalid'));
    expect(result).toMatchObject({ success: false, settingsMutation: 'none' });
    expect(transport.setConfigOption).not.toHaveBeenCalled();
    expect((executor as any).settingsBlocked).toBe(false);
    expect((await executor.setEffort('high')).success).toBe(true);
  });

  it('resolves delegated prompts after resume, missing-session fallback and reset', async () => {
    await executor.destroy();
    executor = create(true);
    let initialized: string | undefined;
    const resolvePrompt = vi.fn((id: string | null) => id === initialized ? 'task only' : 'instructions and task');
    const run = async () => {
      expect(await executor.execute('fallback', { resolvePrompt })).toMatchObject({ success: true });
      initialized = executor.getSessionId()!;
      return transport.prompt.mock.calls.at(-1)?.[1];
    };
    expect(await run()).toEqual([{ type: 'text', text: 'instructions and task' }]);
    await executor.destroy();
    executor = create(true);
    expect(await run()).toEqual([{ type: 'text', text: 'task only' }]);
    await executor.destroy();
    transport.loadSession.mockRejectedValueOnce(new Error('Session not found'));
    transport.newSession.mockResolvedValueOnce({ sessionId: 'replacement' });
    executor = create(true);
    expect(await run()).toEqual([{ type: 'text', text: 'instructions and task' }]);
    expect(resolvePrompt).toHaveBeenLastCalledWith('replacement');
    executor.resetContext();
    transport.newSession.mockResolvedValueOnce({ sessionId: 'after-reset' });
    expect(await run()).toEqual([{ type: 'text', text: 'instructions and task' }]);
  });

  it('does not resolve or dispatch a prompt when native startup fails', async () => {
    transport.initialize.mockRejectedValueOnce(new Error('Synthetic startup failure'));
    const resolvePrompt = vi.fn(() => 'instructions');
    expect(await executor.execute('task', { resolvePrompt })).toMatchObject({ success: false });
    expect(resolvePrompt).not.toHaveBeenCalled();
    expect(transport.prompt).not.toHaveBeenCalled();
    expect(await executor.execute('task', { resolvePrompt })).toMatchObject({ success: true });
    expect(transport.prompt).toHaveBeenCalledWith('output-session', [{ type: 'text', text: 'instructions' }]);
  });

  it('excludes interleaved thoughts without filtering ordinary response wording', async () => {
    transport.prompt.mockImplementationOnce(async () => {
      callbacks.onThoughtChunk?.({ type: 'text', text: '[private](secret.txt "attachment")' });
      callbacks.onTextChunk?.({ type: 'text', text: 'Thinking about ' });
      callbacks.onThoughtChunk?.({ type: 'text', text: '[private](secret.txt "attachment")' });
      callbacks.onTextChunk?.({ type: 'text', text: '**documentation**.' });
      callbacks.onThoughtChunk?.({ type: 'text', text: '[private](secret.txt "attachment")' });
      return { stopReason: 'end_turn' };
    });
    const stream = vi.fn(), display = vi.fn();
    const result = await executor.execute('review', { onStream: stream, onDisplayText: display });
    expect(result).toMatchObject({ success: true, output: 'Thinking about **documentation**.' });
    expect(stream.mock.calls).toEqual([['Thinking about '], ['**documentation**.']]);
    expect(display.mock.calls).toEqual(stream.mock.calls);
    expect(transport.setConfigOption.mock.calls.filter(([, id]) => id !== 'mode')).toEqual([]);
  });

  it('reads cached native model/effort options without starting or querying a backend', async () => {
    expect(executor.getExecutionMetadata()).toMatchObject({ modelSource: 'default', effortSource: 'default' });
    expect(transport.initialize).not.toHaveBeenCalled();
    transport.newSession.mockResolvedValueOnce({ sessionId: 'metadata-session', configOptions: [
      { id: 'model', currentValue: 'native-model' },
      { id: ({ Kimi: 'thinking', OpenCode: 'effort', ZCode: 'thought', DSH: 'reasoning_effort' })[_backend], currentValue: _backend === 'Kimi' ? 'on' : 'high' },
    ] });
    await executor.execute('inspect', {});
    const before = transport.prompt.mock.calls.length;
    expect(executor.getExecutionMetadata()).toMatchObject({ model: 'native-model', modelSource: 'reported' });
    expect(executor.getExecutionMetadata()).toMatchObject({ reasoningEffort: _backend === 'Kimi' ? 'on' : 'high', effortSource: 'reported' });
    expect(transport.prompt.mock.calls.length).toBe(before);
    expect(transport.setConfigOption.mock.calls.filter(([, id]) => id !== 'mode')).toEqual([]);
    callbacks.onConfigOptions?.([{ id: 'model', currentValue: 'updated-model' }]);
    expect(executor.getExecutionMetadata()).toMatchObject({ model: 'updated-model', modelSource: 'reported' });
  });

  it('does not attribute previous-client settings when a resumed client omits native options', async () => {
    transport.newSession.mockResolvedValueOnce({ sessionId: 'metadata-session', configOptions: [
      { id: 'model', currentValue: 'previous-model', options: [{ value: 'previous-model', name: 'Previous model' }] },
      { id: ({ Kimi: 'thinking', OpenCode: 'effort', ZCode: 'thought', DSH: 'reasoning_effort' })[_backend], currentValue: 'high' },
    ] });
    await executor.execute('first', {});
    expect(executor.getExecutionMetadata()).toMatchObject({ modelSource: 'reported', effortSource: 'reported' });
    (executor as any).destroyClient();
    transport.loadSession.mockResolvedValueOnce({});
    await executor.execute('second', {});
    expect(executor.getExecutionMetadata()).toMatchObject({ model: undefined, modelSource: 'default', reasoningEffort: undefined, effortSource: 'default' });
    expect(await executor.listModels()).toMatchObject([{ id: 'previous-model' }]);
    expect(transport.setConfigOption.mock.calls.filter(([, id]) => id !== 'mode')).toEqual([]);
  });

  it('finishes a thought-only turn with empty output', async () => {
    transport.prompt.mockImplementationOnce(async () => {
      callbacks.onThoughtChunk?.({ type: 'text', text: 'PRIVATE_ONLY' });
      return { stopReason: 'end_turn' };
    });
    const stream = vi.fn(), display = vi.fn();
    await expect(executor.execute('review', { onStream: stream, onDisplayText: display }))
      .resolves.toMatchObject({ success: true, output: '' });
    expect(stream).not.toHaveBeenCalled();
    expect(display).not.toHaveBeenCalled();
  });

  it('retains public images, plans, and tool events', async () => {
    const image = { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' } as const;
    transport.prompt.mockImplementationOnce(async () => {
      callbacks.onThoughtChunk?.(image);
      callbacks.onTextChunk?.(image);
      callbacks.onPlan?.([{ content: 'Review documentation', status: 'in_progress' }]);
      callbacks.onToolCall?.({ toolCallId: 'read-1', kind: 'read', rawInput: { file_path: 'README.md' } });
      callbacks.onToolResult?.({ toolCallId: 'read-1', status: 'completed', rawOutput: 'Document contents' });
      return { stopReason: 'end_turn' };
    });
    const onImage = vi.fn(), onPlanMode = vi.fn(), onToolUse = vi.fn(), onToolResult = vi.fn();
    await executor.execute('review', { onImage, onPlanMode, onToolUse, onToolResult });
    expect(onImage).toHaveBeenCalledTimes(1);
    expect(onImage).toHaveBeenCalledWith(image);
    expect(onPlanMode).toHaveBeenCalledWith('[in_progress] Review documentation');
    expect(onToolUse).toHaveBeenCalledWith({ id: 'read-1', name: 'Read', input: { file_path: 'README.md' } });
    expect(onToolResult).toHaveBeenCalledWith({ tool_use_id: 'read-1', content: 'Document contents', is_error: false });
  });

  it('preserves web tool text, nested content and structured raw output without emptying results', async () => {
    const entry = { title: 'Documentation', url: 'https://example.com/docs', snippet: 'Public excerpt' };
    transport.prompt.mockImplementationOnce(async () => {
      callbacks.onToolCall?.({ toolCallId: 'web-text', kind: 'fetch', title: 'Fetch docs', rawInput: { url: entry.url } });
      callbacks.onToolResult?.({ toolCallId: 'web-text', status: 'completed', content: [{ type: 'text', text: 'Web excerpt' }] });
      callbacks.onToolResult?.({ toolCallId: 'web-nested', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Nested excerpt' } }] });
      callbacks.onToolResult?.({ toolCallId: 'web-raw', status: 'completed', rawOutput: { results: [entry] } });
      callbacks.onToolResult?.({ toolCallId: 'web-failed', status: 'failed', rawOutput: 'Fetch failed' });
      return { stopReason: 'end_turn' };
    });
    const onToolResult = vi.fn();
    await executor.execute('look up docs', { onToolResult });
    expect(onToolResult.mock.calls.map(([result]) => result)).toEqual([
      { tool_use_id: 'web-text', content: 'Web excerpt', is_error: false },
      { tool_use_id: 'web-nested', content: 'Nested excerpt', is_error: false },
      { tool_use_id: 'web-raw', content: JSON.stringify({ results: [entry] }), is_error: false },
      { tool_use_id: 'web-failed', content: 'Fetch failed', is_error: true },
    ]);
  });

  it('preserves per-call titles through argument updates without adding them to response text', async () => {
    transport.prompt.mockImplementationOnce(async () => {
      callbacks.onToolCall?.({ toolCallId: 'command-1', kind: 'execute', title: 'Preparing tests', rawInput: { command: 'npm test' } });
      callbacks.onToolCall?.({ toolCallId: 'command-1', title: 'Run unit tests' });
      callbacks.onToolResult?.({ toolCallId: 'command-1', status: 'completed', rawOutput: 'Passed' });
      return { stopReason: 'end_turn' };
    });
    const onToolUse = vi.fn(), onToolResult = vi.fn();
    const result = await executor.execute('review', { onToolUse, onToolResult });
    expect(onToolUse.mock.calls.map(([tool]) => tool)).toEqual([
      { id: 'command-1', name: 'Bash', title: 'Preparing tests', input: { command: 'npm test' } },
      { id: 'command-1', name: 'Bash', title: 'Run unit tests', input: { command: 'npm test' } },
    ]);
    expect(onToolResult).toHaveBeenCalledWith({ tool_use_id: 'command-1', content: 'Passed', is_error: false });
    expect(result.output).toBe('');
  });

  it('does not turn terminal-only titles into synthetic starts for owned, repeated or orphan results', async () => {
    const events: any[] = [];
    transport.prompt.mockImplementationOnce(async () => {
      callbacks.onToolCall?.({ toolCallId: 'command-1', kind: 'execute', rawInput: { command: 'npm test' } });
      callbacks.onToolResult?.({ toolCallId: 'command-1', title: 'Run unit tests', status: 'failed', rawOutput: 'Failed' });
      callbacks.onToolResult?.({ toolCallId: 'command-1', title: 'Repeated title', status: 'failed' });
      callbacks.onToolResult?.({ toolCallId: 'orphan', title: 'Orphan title', status: 'completed' });
      return { stopReason: 'end_turn' };
    });
    await executor.execute('review', { onToolUse: tool => events.push(['use', tool]), onToolResult: tool => events.push(['result', tool]) });
    expect(events.slice(0, 2)).toEqual([
      ['use', { id: 'command-1', name: 'Bash', input: { command: 'npm test' } }],
      ['result', { tool_use_id: 'command-1', content: 'Failed', is_error: true }],
    ]);
    expect(events.map(([type]) => type)).toEqual(['use', 'result', 'result', 'result']);
  });

  it('does not manufacture labels from commands, plans or thoughts when a tool has no title', async () => {
    transport.prompt.mockImplementationOnce(async () => {
      callbacks.onThoughtChunk?.({ type: 'text', text: 'PRIVATE_THOUGHT' });
      callbacks.onPlan?.([{ content: 'Execution-wide plan', status: 'in_progress' }]);
      callbacks.onToolCall?.({ toolCallId: 'command-1', kind: 'execute', rawInput: { command: 'npm test' } });
      return { stopReason: 'end_turn' };
    });
    const onToolUse = vi.fn();
    await executor.execute('review', { onToolUse });
    expect(onToolUse).toHaveBeenCalledWith({ id: 'command-1', name: 'Bash', input: { command: 'npm test' } });
  });

  it.each([false, true])('preserves replay semantics and filters thoughts with worker=%s', async managed => {
    await executor.execute('first turn', {});
    await executor.destroy();
    executor = create(managed);
    transport.loadSession.mockImplementationOnce(async () => {
      callbacks.onThoughtChunk?.({ type: 'text', text: 'PRIVATE_REPLAY' });
      callbacks.onTextChunk?.({ type: 'text', text: 'Historical answer' });
      return { configOptions: [] };
    });
    transport.prompt.mockImplementationOnce(async () => {
      callbacks.onTextChunk?.({ type: 'text', text: 'Fresh answer' });
      return { stopReason: 'end_turn' };
    });
    const stream = vi.fn(), activity = vi.fn();
    const suppressReplay = managed || _backend === 'DSH';
    await expect(executor.execute('next turn', { onStream: stream, onActivity: activity }))
      .resolves.toMatchObject({ success: true, output: suppressReplay ? 'Fresh answer' : 'Historical answerFresh answer' });
    expect(transport.loadSession).toHaveBeenCalled();
    expect(stream.mock.calls.flat()).toEqual(suppressReplay ? ['Fresh answer'] : ['Historical answer', 'Fresh answer']);
    expect(activity.mock.calls).toEqual([[{ source: 'public_text', text: 'Fresh answer' }]]);
  });

  it('does not turn restored historical text, tools or plans into current activity', async () => {
    await executor.execute('first turn', {});
    await executor.destroy();
    executor = create();
    transport.loadSession.mockImplementationOnce(async () => {
      callbacks.onTextChunk?.({ type: 'text', text: 'Historical answer' });
      callbacks.onToolCall?.({ toolCallId: 'historical-tool', kind: 'execute', title: 'Archived command', status: 'completed' });
      callbacks.onPlan?.([{ content: 'Archived plan', priority: 'high', status: 'in_progress' }]);
      return { configOptions: [] };
    });
    const activity = vi.fn();
    await expect(executor.execute('new empty turn', { onActivity: activity })).resolves.toMatchObject({ success: true });
    expect(transport.loadSession).toHaveBeenCalled();
    expect(activity).not.toHaveBeenCalled();
  });

  it.each([false, true])('preserves interactive input with question=%s', async question => {
    let selected = -1;
    transport.prompt.mockImplementationOnce(async () => {
      callbacks.onThoughtChunk?.({ type: 'text', text: 'PRIVATE_PROMPT' });
      selected = await callbacks.onPermissionRequest!('Choose an action', question ? [
        { optionId: 'q0_a', kind: 'allow_once', name: 'First' },
        { optionId: 'q0_b', kind: 'allow_once', name: 'Second' },
      ] : [
        { optionId: 'yes', kind: 'allow_once' },
        { optionId: 'no', kind: 'reject_once' },
      ]);
      callbacks.onTextChunk?.({ type: 'text', text: 'Selection received' });
      return { stopReason: 'end_turn' };
    });
    const stream = vi.fn();
    const running = executor.execute('review', { onStream: stream });
    await vi.waitFor(() => expect(executor.isWaitingInput()).toBe(true));
    expect(stream.mock.calls.flat().join('')).toContain('Choose an action');
    expect(executor.sendInput(question ? '2' : 'yes')).toBe(true);
    const result = await running;
    expect(selected).toBe(question ? 1 : 0);
    expect(result.success).toBe(true);
    expect(result.output).toContain('Selection received');
    expect(result.output).not.toContain('PRIVATE_PROMPT');
    expect(stream.mock.calls.flat().join('')).not.toContain('PRIVATE_PROMPT');
  });

  it('marks interactive input pending before streaming its prompt', async () => {
    let selected: Promise<number> | undefined;
    transport.prompt.mockImplementationOnce(async () => {
      selected = callbacks.onPermissionRequest!('Write file', [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }]);
      return { stopReason: 'end_turn' };
    });
    const waiting: boolean[] = [];
    const running = executor.execute('review', { onStream: () => { waiting.push(executor.isWaitingInput()); } });
    await vi.waitFor(() => expect(waiting).toEqual([true]));
    expect(executor.sendInput('no')).toBe(true);
    expect(await selected).toBe(1);
    await running;
  });

  it.each([false, true])('cancels required input on an unattended run without waiting (question=%s)', async question => {
    const outcomes: number[] = [];
    transport.prompt.mockImplementationOnce(async () => {
      const options = question
        ? [{ optionId: 'q0_a', kind: 'allow_once' as const, name: 'First' }, { optionId: 'q0_skip', kind: 'reject_once' as const, name: 'Skip' }]
        : [{ optionId: 'yes', kind: 'allow_once' as const }, { optionId: 'always', kind: 'allow_always' as const }, { optionId: 'no', kind: 'reject_once' as const }];
      // A second required interaction in the same turn is also cancelled, but reported once.
      outcomes.push(await callbacks.onPermissionRequest!('Choose an action', options));
      outcomes.push(await callbacks.onPermissionRequest!('Another action', options));
      return { stopReason: 'end_turn' };
    });
    const stream = vi.fn();
    const onUnattendedInputRequired = vi.fn(() => expect(executor.isWaitingInput()).toBe(false));
    const result = await executor.execute('scheduled', { onStream: stream, onUnattendedInputRequired } as Parameters<typeof executor.execute>[1]);
    expect(outcomes).toEqual([-1, -1]);
    expect(onUnattendedInputRequired).toHaveBeenCalledTimes(1);
    expect(executor.isWaitingInput()).toBe(false);
    expect(executor.sendInput('yes')).toBe(false);
    expect(stream.mock.calls.flat().join('')).not.toContain('Choose an action');
    expect(result.output ?? '').not.toContain('Reply');
    // The next ordinary interactive turn is unaffected.
    let selected: Promise<number> | undefined;
    transport.prompt.mockImplementationOnce(async () => {
      selected = callbacks.onPermissionRequest!('Later action', [{ optionId: 'yes', kind: 'allow_once' }]);
      return { stopReason: 'end_turn' };
    });
    const next = executor.execute('ordinary');
    await vi.waitFor(() => expect(executor.isWaitingInput()).toBe(true));
    expect(executor.sendInput('yes')).toBe(true);
    expect(await selected).toBe(0);
    await next;
  });
});

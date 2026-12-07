import { applySettingsSelection } from '../../src/settings/SettingsSelection';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { PiExecutor } from '../../src/executor/PiExecutor';
import type { PiLaunchOptions, PiRpcResponse, PiTransport } from '../../src/executor/pi/PiTypes';

const isolation = vi.hoisted(() => ({ home: '' }));
vi.mock('os', async load => {
  const actual = await load<typeof import('os')>();
  const homedir = () => isolation.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});


const models = [
  { id: 'gemini-3-flash', name: 'Gemini 3 Flash', provider: 'google', reasoning: true, input: ['text', 'image'] },
  { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', provider: 'anthropic', reasoning: true, input: ['text', 'image'] },
];

class FakePiTransport implements PiTransport {
  running = false;
  starts = 0;
  launch: PiLaunchOptions;
  events = new Set<(event: Record<string, any>) => void>();
  request = vi.fn(async (command: Record<string, unknown>): Promise<PiRpcResponse> => {
    if (command.type === 'prompt') {
      this.emit({ type: 'agent_start' });
      this.emit({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'done' },
      });
      this.emit({
        type: 'tool_execution_start',
        toolCallId: 'tool-1',
        toolName: 'bash',
        args: { command: 'pwd' },
      });
      this.emit({
        type: 'tool_execution_end',
        toolCallId: 'tool-1',
        toolName: 'bash',
        result: { content: [{ type: 'text', text: '/tmp' }] },
        isError: false,
      });
      this.emit({ type: 'agent_settled' });
      return { type: 'response', command: 'prompt', success: true };
    }
    if (command.type === 'get_state') {
      return {
        type: 'response',
        command: 'get_state',
        success: true,
        data: { sessionId: 'sess-pi-1', sessionFile: path.join(this.launch.sessionDir ?? '/tmp', 'sess-pi-1.jsonl') },
      };
    }
    if (command.type === 'get_available_models') {
      return { type: 'response', command: 'get_available_models', success: true, data: { models } };
    }
    if (command.type === 'get_session_stats') {
      return {
        type: 'response',
        command: 'get_session_stats',
        success: true,
        data: {
          tokens: { input: 50000, output: 10000, cacheRead: 40000, cacheWrite: 5000, total: 105000 },
          contextUsage: { tokens: 60000, contextWindow: 200000, percent: 30 },
        },
      };
    }
    if (command.type === 'set_model') {
      return { type: 'response', command: 'set_model', success: true, data: models[1] };
    }
    if (command.type === 'set_thinking_level') {
      return { type: 'response', command: 'set_thinking_level', success: true };
    }
    if (command.type === 'get_available_thinking_levels') {
      return {
        type: 'response',
        command: 'get_available_thinking_levels',
        success: true,
        data: { levels: ['off', 'minimal', 'low', 'medium', 'high'] },
      };
    }
    if (command.type === 'compact') {
      return { type: 'response', command: 'compact', success: true, data: { summary: 'compacted' } };
    }
    if (command.type === 'get_commands') {
      return {
        type: 'response',
        command: 'get_commands',
        success: true,
        data: { commands: [{ name: 'skill:review', description: 'Review diffs', source: 'skill' }] },
      };
    }
    if (command.type === 'new_session' || command.type === 'abort' || command.type === 'clear_queue') {
      return { type: 'response', command: String(command.type), success: true };
    }
    return { type: 'response', command: String(command.type), success: true };
  });
  send = vi.fn();

  constructor(launch: PiLaunchOptions) {
    this.launch = launch;
  }

  async start(): Promise<void> {
    this.starts += 1;
    this.running = true;
  }

  onEvent(handler: (event: Record<string, any>) => void): () => void {
    this.events.add(handler);
    return () => this.events.delete(handler);
  }

  async stop(): Promise<void> {
    this.running = false;
  }

  isRunning(): boolean {
    return this.running;
  }

  isOfflineSettingsIdle(): boolean {
    return !this.running;
  }

  updateLaunch(partial: Partial<PiLaunchOptions>): void {
    this.launch = { ...this.launch, ...partial };
  }

  emit(event: Record<string, any>): void {
    for (const handler of this.events) handler(event);
  }
}

describe('PiExecutor', () => {
  let home: string;
  let project: string;
  let transport: FakePiTransport;
  let executor: PiExecutor;

  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pi-executor-test-')));
    isolation.home = home;
    vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home);
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    project = path.join(home, 'project');
    await fs.mkdir(project);
    executor = new PiExecutor(new DirectoryGuard([home]), {
      initialWorkingDirectory: project,
      threadId: 'thread-pi',
      sessionBaseDir: path.join(home, '.remote-cli', 'pi-sessions'),
      clientFactory: (launch) => {
        transport = new FakePiTransport(launch);
        return transport;
      },
    });
  });

  afterEach(async () => {
    await executor.destroy();
    await fs.rm(home, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('preserves a healthy host after an unresolved model refusal and accepts a later valid model', async () => {
    await executor.listModels();
    // Exercise the resolver refusal contract without changing native alias fallback.
    vi.spyOn(executor as any, 'resolveModel').mockResolvedValueOnce(null);
    const failed = await applySettingsSelection(executor, 'pi', 'model', 'unknown-model', {}, false,
      () => executor.setModel('unknown-model'));
    expect(failed).toMatchObject({ success: false, settingsMutation: 'none' });
    expect(transport.request.mock.calls.some(([command]) => command.type === 'set_model')).toBe(false);
    expect((executor as any).settingsBlocked).toBe(false);
    const starts = transport.starts;
    const request = transport.request.getMockImplementation()!;
    transport.request.mockImplementation(async command => command.type === 'get_state'
      ? { type: 'response', command: 'get_state', success: true, data: { model: models[1] } }
      : request(command));
    const success = await applySettingsSelection(executor, 'pi', 'model', 'anthropic/claude-sonnet-4', {}, false,
      () => executor.setModel('anthropic/claude-sonnet-4'));
    expect(success.success).toBe(true);
    expect(transport.starts).toBe(starts);
    expect((executor as any).settingsBlocked).toBe(false);
  });

  it.each(['cold', 'lost', 'replaced'] as const)('does not claim a no-mutation refusal after a %s transport', async state => {
    if (state !== 'cold') await executor.listModels();
    const resolve = (executor as any).resolveModel.bind(executor);
    vi.spyOn(executor as any, 'resolveModel').mockImplementation(async value => {
      await resolve(value);
      return null;
    });
    const request = transport.request.getMockImplementation()!;
    transport.request.mockImplementation(async command => {
      const response = await request(command);
      if (command.type === 'get_available_models') {
        if (state === 'lost') transport.running = false;
        if (state === 'replaced') {
          const replacement = new FakePiTransport(transport.launch);
          replacement.running = true;
          (executor as any).client = replacement;
        }
      }
      return response;
    });
    const result = await executor.setModel('unknown-model');
    expect(result.success).toBe(false);
    expect(result.settingsMutation).toBeUndefined();
    expect(transport.request.mock.calls.some(([command]) => command.type === 'set_model')).toBe(false);
  });

  it('preserves native alias fallback and fences an unconfirmed native model rejection', async () => {
    await executor.listModels();
    const request = transport.request.getMockImplementation()!;
    transport.request.mockImplementation(async command => command.type === 'set_model'
      ? { type: 'response', command: 'set_model', success: false, error: 'Native rejection' }
      : request(command));
    const result = await applySettingsSelection(executor, 'pi', 'model', 'native-only-alias', {}, false,
      () => executor.setModel('native-only-alias'));
    expect(transport.request).toHaveBeenCalledWith({ type: 'set_model', provider: undefined, modelId: 'native-only-alias' });
    expect(result.success).toBe(false);
    expect(result.settingsMutation).toBeUndefined();
    expect((executor as any).settingsBlocked).toBe(true);
  });

  it.each(['missing-model', 'failed-reply', 'provider', 'effort'] as const)('rejects %s during final native selection verification', async defect => {
    await executor.listModels();
    const request = transport.request.getMockImplementation()!;
    transport.request.mockImplementation(async command => command.type === 'get_state'
      ? { type: 'response', command: 'get_state', success: defect !== 'failed-reply',
        data: { model: defect === 'missing-model' ? undefined : models[1], thinkingLevel: 'high' } }
      : request(command));
    await expect(executor.verifySettingsSelection(undefined, defect === 'effort' ? 'low' : 'high',
      defect === 'provider' ? 'other-provider' : undefined)).rejects.toThrow('unavailable or mismatched');
  });

  it.each(['invalid', 'unavailable', 'rejected', 'transport-error'] as const)(
    'distinguishes known no-mutation refusal from uncertain %s effort outcomes', async outcome => {
      await executor.listModels();
      const request = transport.request.getMockImplementation()!;
      transport.request.mockImplementation(async command => {
        if (command.type === 'get_available_thinking_levels' && outcome === 'unavailable') {
          return { type: 'response', command: String(command.type), success: true, data: { levels: [] } };
        }
        if (command.type === 'set_thinking_level') {
          if (outcome === 'transport-error') throw new Error('Synthetic transport failure');
          return { type: 'response', command: String(command.type), success: false };
        }
        return request(command);
      });
      const value = outcome === 'invalid' ? 'invalid' : 'high';
      const result = await applySettingsSelection(executor, 'pi', 'effort', value, {}, false,
        () => executor.setEffort(value));
      expect(result.success).toBe(false);
      const noMutation = outcome === 'invalid' || outcome === 'unavailable';
      expect((executor as any).settingsBlocked).toBe(!noMutation);
      expect(transport.request.mock.calls.some(([command]) => command.type === 'set_thinking_level')).toBe(!noMutation);
      expect(result.settingsMutation).toBe(noMutation ? 'none' : undefined);
    });

  it.each([false, undefined])('refuses cold preview without affirmative transport retirement proof (%s)', async proof => {
    expect(executor.canPreviewSettings()).toBe(true);
    if (proof === undefined) (transport as any).isOfflineSettingsIdle = undefined;
    else vi.spyOn(transport, 'isOfflineSettingsIdle').mockReturnValue(false);
    expect(transport.isRunning()).toBe(false);
    expect(executor.canPreviewSettings()).toBe(false);
    expect(transport.starts).toBe(0);
    expect(executor.getSessionId()).toBeNull();
  });

  it('requires native state confirmation and preserves files while fencing a mismatched model', async () => {
    expect(executor.canPreviewSettings()).toBe(true);
    await executor.setModel('anthropic/claude-sonnet-4');
    const request = transport.request.getMockImplementation()!;
    transport.request.mockImplementation(async command => command.type === 'get_state'
      ? { type: 'response', command: 'get_state', success: true, data: { model: models[1], thinkingLevel: 'high' } }
      : request(command));
    await expect(executor.verifySettingsSelection('anthropic/claude-sonnet-4', 'high')).resolves.toBeUndefined();
    transport.request.mockImplementation(async command => command.type === 'get_state'
      ? { type: 'response', command: 'get_state', success: true, data: { model: models[0], thinkingLevel: 'high' } }
      : request(command));
    await expect(executor.verifySettingsSelection('anthropic/claude-sonnet-4', 'high')).rejects.toThrow('mismatched');
    const pointer = path.join(home, '.remote-cli', 'pi-sessions', 'thread-pi.json');
    const before = await fs.readFile(pointer);
    executor.fenceSettings();
    expect(() => executor.checkHostScheduleSession(executor.getSessionId()!)).toThrow();
    expect(executor.canPreviewSettings()).toBe(false);
    await expect(executor.execute('blocked')).rejects.toThrow('settings are unconfirmed');
    expect(await fs.readFile(pointer)).toEqual(before);
  });

  it('resolves prompt context after native state refresh rather than using a stale pointer', async () => {
    const resolvePrompt = vi.fn((id: string | null) => `Task for ${id}`);
    expect(executor.getSessionId()).toBeNull();
    expect(await executor.execute('fallback', { resolvePrompt })).toMatchObject({ success: true });
    expect(resolvePrompt).toHaveBeenCalledWith('sess-pi-1');
    expect(transport.request).toHaveBeenCalledWith({ type: 'prompt', message: 'Task for sess-pi-1' });
  });

  it.each(['missing-history', 'unconfirmed-state'])('keeps full prompt context for %s despite a saved native ID', async failure => {
    await executor.execute('initialize', {});
    await transport.stop();
    if (failure === 'unconfirmed-state') {
      const sessionFile = path.join(home, 'native-history.jsonl');
      await fs.writeFile(sessionFile, 'synthetic history');
      (executor as any).sessionFile = sessionFile;
      const request = transport.request.getMockImplementation()!;
      transport.request.mockImplementation(command => command.type === 'get_state'
        ? Promise.resolve({ type: 'response', command: 'get_state', success: false }) : request(command));
    }
    const resolvePrompt = vi.fn((id: string | null) => id ? 'task only' : 'instructions and task');
    expect(await executor.execute('fallback', { resolvePrompt })).toMatchObject({ success: true });
    expect(resolvePrompt).toHaveBeenCalledWith(null);
    expect(transport.request).toHaveBeenLastCalledWith({ type: 'prompt', message: 'instructions and task' });
  });

  it('reads model and effort from already-required state responses without adding RPC calls', async () => {
    expect(executor.getExecutionMetadata()).toMatchObject({ modelSource: 'default', effortSource: 'default' });
    expect(transport.request).not.toHaveBeenCalled();
    const request = transport.request.getMockImplementation()!;
    transport.request.mockImplementation(async command => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'message_end', message: { role: 'assistant', model: 'native-model', content: [] } });
        expect(executor.getExecutionMetadata().model).toBe('native-model');
        transport.emit({ type: 'message_end', message: { role: 'assistant', model: 'native-model', provider: 'provider', content: [] } });
      }
      const response = await request(command);
      return command.type === 'get_state' ? { ...response, data: { ...response.data, model: { id: 'native-model', provider: 'provider' }, thinkingLevel: 'high' } } : response;
    });
    await executor.execute('metadata', {});
    const calls = transport.request.mock.calls.length;
    expect(executor.getExecutionMetadata()).toMatchObject({ model: 'provider/native-model', modelSource: 'reported', reasoningEffort: 'high', effortSource: 'reported' });
    expect(transport.request.mock.calls).toHaveLength(calls);
    await executor.setModel('google/gemini-3-flash');
    expect(executor.getExecutionMetadata()).toMatchObject({ model: 'google/gemini-3-flash', modelSource: 'configured' });
    await executor.setEffort('low');
    expect(executor.getExecutionMetadata()).toMatchObject({ reasoningEffort: 'low', effortSource: 'configured' });
  });

  it.each(['reset', 'restart'])('drops previous native settings after a %s without a fresh state report', async action => {
    const request = transport.request.getMockImplementation()!;
    transport.request.mockImplementation(async command => {
      const response = await request(command);
      return command.type === 'get_state' && transport.starts === 1
        ? { ...response, data: { ...response.data, model: { id: 'previous-model', provider: 'provider' }, thinkingLevel: 'high' } } : response;
    });
    await executor.execute('first', {});
    expect(executor.getExecutionMetadata()).toMatchObject({ modelSource: 'reported', effortSource: 'reported' });
    if (action === 'reset') executor.resetContext();
    else await transport.stop();
    await executor.execute('second', {});
    expect(executor.getExecutionMetadata()).toMatchObject({ model: undefined, modelSource: 'default', reasoningEffort: undefined, effortSource: 'default' });
    expect(transport.request.mock.calls.filter(([command]) => command.type === 'get_available_models')).toHaveLength(0);
  });

  it('keeps malformed native metadata from disrupting session persistence', async () => {
    const request = transport.request.getMockImplementation()!;
    transport.request.mockImplementation(async command => {
      const response = await request(command);
      return command.type === 'get_state' ? { ...response, data: { ...response.data,
        model: { id: 'native-model', provider: { toString: null, valueOf: null } }, thinkingLevel: 123,
      } } : response;
    });
    await expect(executor.execute('inspect', {})).resolves.toMatchObject({ success: true });
    expect(executor.getExecutionMetadata()).toMatchObject({ model: 'native-model', modelSource: 'reported', effortSource: 'default' });
    const stored = JSON.parse(await fs.readFile(path.join(home, '.remote-cli', 'pi-sessions', 'thread-pi.json'), 'utf8'));
    expect(stored.id).toBe('sess-pi-1');
  });

  it('uses observed native settings in catalogs rather than differing configured values', async () => {
    await executor.listModels();
    (executor as any).model = 'anthropic/claude-sonnet-4';
    (executor as any).effort = 'high';
    (executor as any).reportedModel = 'google/gemini-3-flash';
    (executor as any).reportedEffort = 'low';
    expect(executor.getExecutionMetadata()).toMatchObject({ model: 'google/gemini-3-flash', modelSource: 'reported',
      reasoningEffort: 'low', effortSource: 'reported' });
    const listed = await executor.listModels();
    expect(listed.find(model => model.id === 'google/gemini-3-flash')?.isCurrent).toBe(true);
    expect(listed.find(model => model.id === 'anthropic/claude-sonnet-4')?.isCurrent).not.toBe(true);
    expect((await executor.listEfforts()).current).toBe('low');
  });

  it.each(['message_end', 'turn_end', 'agent_end'])('keeps %s final-only assistant attachment intent separate from thinking and tools', async type => {
    const original = transport.request.getMockImplementation()!;
    const text = '[Report](./report.md "attachment")';
    transport.request.mockImplementation(async command => {
      if (command.type !== 'prompt') return original(command);
      transport.emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '[private](secret.txt "attachment")' } });
      transport.emit({ type: 'tool_execution_end', toolCallId: 'tool-attachment', result: { content: [{ type: 'text', text: '[tool](secret.txt "attachment")' }] }, isError: false });
      const message = { role: 'assistant', content: [{ type: 'text', text }] };
      transport.emit(type === 'agent_end' ? { type, messages: [message] } : { type, message });
      transport.emit({ type: 'agent_settled' });
      return { type: 'response', command: 'prompt', success: true };
    });
    const onDisplayText = vi.fn();
    await expect(executor.execute('Produce report', { onDisplayText })).resolves.toMatchObject({ success: true, output: text });
    expect(onDisplayText.mock.calls.map(([chunk]) => chunk)).toEqual([text]);
  });

  it('streams text, tools, and image input while persisting the Pi session', async () => {
    const chunks: string[] = [];
    const visible: string[] = [];
    const onToolUse = vi.fn();
    const onToolResult = vi.fn();

    const result = await executor.execute('inspect', {
      attachments: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
      onStream: (chunk) => chunks.push(chunk),
      onDisplayText: (chunk) => visible.push(chunk),
      onToolUse,
      onToolResult,
    });

    expect(result).toMatchObject({ success: true, output: 'done', sessionAbbr: 'sess-pi-' });
    expect(transport.launch.approveProject).toBe(true);
    expect(chunks).toEqual(['done']);
    expect(visible).toEqual(['done']);
    expect(transport.request).toHaveBeenCalledWith(expect.objectContaining({
      type: 'prompt',
      message: 'inspect',
      images: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
    }));
    expect(onToolUse).toHaveBeenCalledWith({ id: 'tool-1', name: 'Bash', input: { command: 'pwd' } });
    expect(onToolResult).toHaveBeenCalledWith({ tool_use_id: 'tool-1', content: '/tmp', is_error: false });
    const stored = JSON.parse(await fs.readFile(path.join(home, '.remote-cli', 'pi-sessions', 'thread-pi.json'), 'utf8'));
    expect(stored).toMatchObject({ id: 'sess-pi-1', cwd: project });
  });

  it('confirms a stopped transport before a delegated worker lane can be reused', async () => {
    await executor.execute('inspect');
    await executor.destroy();
    await expect(executor.waitForExit()).resolves.toBeUndefined();
  });

  it('allows an execution to disable both the hard and inactivity deadlines', async () => {
    let resolvePrompt!: (response: PiRpcResponse) => void;
    transport.request.mockImplementation((command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        return new Promise<PiRpcResponse>((resolve) => { resolvePrompt = resolve; });
      }
      return Promise.resolve({ type: 'response', command: String(command.type), success: true });
    });

    const pending = executor.execute('long delegated task', { timeout: 0, inactivityTimeout: 0 });
    await vi.waitFor(() => expect(resolvePrompt).toBeTypeOf('function'));
    expect((executor as any).activeTurn.timeoutTimer).toBeUndefined();
    expect((executor as any).activeTurn.inactivityTimer).toBeUndefined();

    await executor.abort();
    resolvePrompt({ type: 'response', command: 'prompt', success: true });
    await expect(pending).resolves.toMatchObject({ success: false, error: 'Aborted' });
  });

  it('reports a deleted working directory before starting Pi', async () => {
    await fs.rm(project, { recursive: true, force: true });

    const result = await executor.execute('inspect');

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Working directory no longer exists') });
    expect(transport.starts).toBe(0);
    expect(transport.request).not.toHaveBeenCalled();
  });

  it('still reports a genuinely missing Pi executable as not installed', async () => {
    // The directory exists, so the guard passes; the spawn ENOENT must keep its
    // own meaning and not be reported as a working-directory problem.
    transport.start = vi.fn(async () => {
      throw new Error('spawn pi ENOENT');
    });

    const result = await executor.execute('inspect');

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Pi CLI is not installed or not found on PATH') });
    expect(result.error).not.toContain('Working directory no longer exists');
  });

  it('reconfigures delegation without clearing the Pi session or replacing ordinary tools', async () => {
    await executor.execute('first', {});
    expect(transport.launch.delegation).toBeUndefined();
    expect(transport.launch.delegationWorker).toBe(false);
    const session = executor.getSessionId();
    const connection = { url: 'http://127.0.0.1:12345/', token: 'test-token' };
    await executor.configureDelegation(connection);
    await executor.execute('delegate', {});
    expect(transport.launch.delegation).toEqual(connection);
    expect(executor.getSessionId()).toBe(session);
    expect(transport.request.mock.calls.some(([command]) => command.type === 'new_session')).toBe(false);
    await executor.configureDelegation(undefined);
    await executor.execute('ordinary', {});
    expect(transport.launch.delegation).toBeUndefined();
    expect(executor.getSessionId()).toBe(session);
  });

  it('fails a settled agent turn that produced no text', async () => {
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        transport.emit({
          type: 'message_end',
          message: { role: 'assistant', content: [] },
        });
        transport.emit({ type: 'agent_settled' });
        return { type: 'response', command: 'prompt', success: true };
      }
      if (command.type === 'get_last_assistant_text') {
        return { type: 'response', command: 'get_last_assistant_text', success: true, data: { text: '' } };
      }
      if (command.type === 'get_state') {
        return {
          type: 'response',
          command: 'get_state',
          success: true,
          data: { sessionId: 'sess-pi-1', sessionFile: path.join(home, 'sess.jsonl'), isStreaming: false },
        };
      }
      return { type: 'response', command: String(command.type), success: true };
    });

    const result = await executor.execute('hello', {});
    expect(result.success).toBe(false);
    expect(result.error).toContain('without a text response');
  });

  it('lists models, changes model and thinking level, and uses native compaction', async () => {
    const listed = await executor.listModels();
    expect(listed.map((model) => model.id)).toEqual(['google/gemini-3-flash', 'anthropic/claude-sonnet-4']);
    await expect(executor.setModel('anthropic/claude-sonnet-4')).resolves.toMatchObject({ success: true });
    await expect(executor.setEffort('high')).resolves.toMatchObject({ success: true });
    await expect(executor.setEffort('auto')).resolves.toMatchObject({ success: true });
    await expect(executor.compactWhenFull()).resolves.toMatchObject({ success: true, output: 'compacted' });
    expect(transport.request).toHaveBeenCalledWith(expect.objectContaining({
      type: 'set_model',
      provider: 'anthropic',
      modelId: 'claude-sonnet-4',
    }));
    expect(transport.request).toHaveBeenCalledWith(expect.objectContaining({
      type: 'set_thinking_level',
      level: 'high',
    }));
    expect(transport.request).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'set_thinking_level', level: 'medium' }));
    expect(transport.launch.thinking).toBeUndefined();
    expect(transport.request).toHaveBeenCalledWith({ type: 'compact' }, expect.any(Number));
  });

  it('queries available thinking levels for current model and does not mark index 0 as default', async () => {
    const models = await executor.listModels();
    expect(models[0].isDefault).toBeUndefined();
    expect(models[1].isDefault).toBeUndefined();

    // Now set model and check isCurrent and efforts
    await executor.setModel('anthropic/claude-sonnet-4');
    const updatedModels = await executor.listModels();
    expect(updatedModels.find((m) => m.id === 'anthropic/claude-sonnet-4')?.isCurrent).toBe(true);
    expect(updatedModels.find((m) => m.id === 'google/gemini-3-flash')?.isCurrent).toBeUndefined();

    const effortInfo = await executor.listEfforts();
    expect(effortInfo.supportsReset).toBe(true);
    expect(effortInfo.choices).toEqual([
      { value: 'off', displayName: 'off' },
      { value: 'minimal', displayName: 'minimal' },
      { value: 'low', displayName: 'low' },
      { value: 'medium', displayName: 'medium' },
      { value: 'high', displayName: 'high' },
    ]);
    expect(effortInfo.default).toBeUndefined();

    await executor.setEffort('high');
    const withCurrent = await executor.listEfforts();
    expect(withCurrent.current).toBe('high');
  });

  it('returns Pi session and context usage from the official RPC statistics', async () => {
    await expect(executor.getContextUsage()).resolves.toEqual({
      inputTokens: 50000,
      outputTokens: 10000,
      cacheReadTokens: 40000,
      cacheWriteTokens: 5000,
      totalTokens: 105000,
      contextTokens: 60000,
      contextWindow: 200000,
      contextPercent: 30,
    });
    expect(transport.request).toHaveBeenCalledWith({ type: 'get_session_stats' });
  });

  it('returns no usage when an older Pi RPC does not expose session statistics', async () => {
    await executor.listModels();
    transport.request.mockResolvedValueOnce({
      type: 'response',
      command: 'get_session_stats',
      success: false,
      error: 'Unknown command type: get_session_stats',
    });

    await expect(executor.getContextUsage()).resolves.toBeNull();
  });

  it('resets context by dropping the session and recycling the process', async () => {
    const transports: FakePiTransport[] = [];
    await executor.destroy();
    executor = new PiExecutor(new DirectoryGuard([home]), {
      initialWorkingDirectory: project,
      threadId: 'thread-pi',
      sessionBaseDir: path.join(home, '.remote-cli', 'pi-sessions'),
      clientFactory: (launch) => {
        transport = new FakePiTransport(launch);
        transports.push(transport);
        return transport;
      },
    });

    await executor.execute('inspect', {});
    const first = transports[0];
    const pointerPath = path.join(home, '.remote-cli', 'pi-sessions', 'thread-pi.json');
    expect(first.running).toBe(true);
    await expect(fs.readFile(pointerPath, 'utf8')).resolves.toContain('sess-pi-1');

    executor.resetContext();

    expect(first.running).toBe(false);
    expect(first.request).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'new_session' }));
    await expect(fs.access(pointerPath)).rejects.toMatchObject({ code: 'ENOENT' });

    const result = await executor.execute('inspect', {});
    expect(result).toMatchObject({ success: true, output: 'done' });
    expect(transports[1]).toBeDefined();
    expect(transports[1]).not.toBe(first);
    expect(transports[1].request).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'new_session' }));
    await expect(fs.readFile(pointerPath, 'utf8')).resolves.toContain('sess-pi-1');
  });

  it('does not report successful destruction when a reset session has not stopped', async () => {
    await executor.listModels();
    const previous = transport;
    const stop = vi.spyOn(previous, 'stop').mockRejectedValue(new Error('Pi RPC process exit could not be confirmed'));
    try {
      executor.resetContext();
      await expect(executor.destroy()).rejects.toThrow('exit could not be confirmed');
      expect(previous.running).toBe(true);
      expect(transport.starts).toBe(0);
    } finally { stop.mockRestore(); }
  });

  it('does not start a replacement session when destroyed while waiting for the old process', async () => {
    await executor.listModels();
    let exited!: () => void;
    const previous = transport;
    const exit = new Promise<void>(resolve => { exited = resolve; });
    const stop = vi.spyOn(previous, 'stop').mockImplementation(async () => { await exit; previous.running = false; });
    try {
      executor.resetContext();
      const query = expect(executor.listModels()).rejects.toThrow('Executor has been destroyed');
      const destroying = executor.destroy();
      exited();
      await destroying;
      await query;
      expect(transport.starts).toBe(0);
    } finally { exited(); stop.mockRestore(); }
  });

  it('restores native model defaults by recycling without guessing the first model', async () => {
    await executor.listModels();
    await expect(executor.setModel('anthropic/claude-sonnet-4')).resolves.toMatchObject({ success: true });
    const sessionFile = transport.launch.sessionFile;
    transport.request.mockClear();
    await executor.clearModel();
    expect(transport.running).toBe(false);
    expect(transport.request).not.toHaveBeenCalled();
    expect(transport.launch.model).toBeUndefined();
    await executor.listModels();
    expect(transport.launch.sessionFile).toBe(sessionFile);
    expect(transport.request).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'set_model' }));
  });

  it('rejects a global thinking level if the selected model does not advertise it', async () => {
    const original = transport.request.getMockImplementation()!;
    transport.request.mockImplementation(command => command.type === 'get_available_thinking_levels'
      ? Promise.resolve({ type: 'response', command: 'get_available_thinking_levels', success: true, data: { levels: ['off', 'low'] } })
      : original(command));
    await expect(executor.setEffort('high')).resolves.toMatchObject({ success: false });
    expect(transport.request).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'set_thinking_level' }));
  });

  it('surfaces agent_end errors instead of an empty successful turn', async () => {
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        transport.emit({
          type: 'agent_end',
          willRetry: false,
          messages: [{
            role: 'assistant',
            content: [],
            stopReason: 'error',
            errorMessage: '403 quota exceeded',
          }],
        });
        transport.emit({ type: 'agent_settled' });
        return { type: 'response', command: 'prompt', success: true };
      }
      if (command.type === 'get_last_assistant_text') {
        return { type: 'response', command: 'get_last_assistant_text', success: true, data: { text: '' } };
      }
      if (command.type === 'get_state') {
        return {
          type: 'response',
          command: 'get_state',
          success: true,
          data: { sessionId: 'sess-pi-1', sessionFile: path.join(home, 'sess.jsonl'), isStreaming: false },
        };
      }
      return { type: 'response', command: String(command.type), success: true };
    });

    const result = await executor.execute('hello', {});
    expect(result.success).toBe(false);
    expect(result.error).toContain('403 quota exceeded');
  });

  it('uses the agent_end retry error when the turn settles without text', async () => {
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        transport.emit({
          type: 'agent_end',
          willRetry: true,
          messages: [{
            role: 'assistant',
            content: [],
            stopReason: 'error',
            errorMessage: '529 overloaded',
          }],
        });
        transport.emit({ type: 'agent_settled' });
        return { type: 'response', command: 'prompt', success: true };
      }
      if (command.type === 'get_last_assistant_text') {
        return { type: 'response', command: 'get_last_assistant_text', success: true, data: { text: '' } };
      }
      if (command.type === 'get_state') {
        return {
          type: 'response',
          command: 'get_state',
          success: true,
          data: { sessionId: 'sess-pi-1', isStreaming: false },
        };
      }
      return { type: 'response', command: String(command.type), success: true };
    });

    const result = await executor.execute('hello', {});
    expect(result.success).toBe(false);
    expect(result.error).toContain('529 overloaded');
  });

  it('keeps the retry error when agent_settled arrives before auto_retry_end', async () => {
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        transport.emit({
          type: 'agent_end',
          willRetry: true,
          messages: [{
            role: 'assistant',
            content: [],
            stopReason: 'error',
            errorMessage: '529 overloaded',
          }],
        });
        transport.emit({ type: 'agent_settled' });
        transport.emit({
          type: 'auto_retry_end',
          success: false,
          attempt: 3,
          finalError: '529 overloaded_error: Overloaded',
        });
        return { type: 'response', command: 'prompt', success: true };
      }
      if (command.type === 'get_last_assistant_text') {
        return { type: 'response', command: 'get_last_assistant_text', success: true, data: { text: '' } };
      }
      if (command.type === 'get_state') {
        return {
          type: 'response',
          command: 'get_state',
          success: true,
          data: { sessionId: 'sess-pi-1', isStreaming: false },
        };
      }
      return { type: 'response', command: String(command.type), success: true };
    });

    const result = await executor.execute('hello', {});
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/529/);
  });

  it('streams Pi retry progress without adding it to the final model output', async () => {
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        transport.emit({
          type: 'auto_retry_start',
          attempt: 1,
          maxAttempts: 3,
          delayMs: 2000,
          errorMessage: '529 overloaded',
        });
        transport.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'recovered' } });
        transport.emit({ type: 'auto_retry_end', success: true, attempt: 2 });
        transport.emit({ type: 'agent_settled' });
        return { type: 'response', command: 'prompt', success: true };
      }
      if (command.type === 'get_state') {
        return { type: 'response', command: 'get_state', success: true, data: { sessionId: 'sess-pi-1' } };
      }
      return { type: 'response', command: String(command.type), success: true };
    });
    const chunks: string[] = [];

    const result = await executor.execute('hello', { onStream: (chunk) => chunks.push(chunk) });

    expect(result).toMatchObject({ success: true, output: 'recovered' });
    expect(chunks.join('')).toContain('Pi retry 1/3 in 2s: 529 overloaded');
    expect(result.output).not.toContain('Pi retry');
  });

  it('ignores message tool-call deltas and emits tools from execution events once', async () => {
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        transport.emit({
          type: 'message_update',
          assistantMessageEvent: {
            type: 'toolcall_end',
            toolCall: { id: 'tool-current', name: 'bash', arguments: { command: 'pwd' } },
          },
        });
        transport.emit({
          type: 'tool_execution_start',
          toolCallId: 'tool-current',
          toolName: 'bash',
          args: { command: 'pwd' },
        });
        transport.emit({
          type: 'tool_execution_end',
          toolCallId: 'tool-current',
          result: { content: [{ type: 'text', text: '/tmp' }] },
          isError: false,
        });
        transport.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'done' } });
        transport.emit({ type: 'agent_settled' });
        return { type: 'response', command: 'prompt', success: true };
      }
      if (command.type === 'get_state') {
        return { type: 'response', command: 'get_state', success: true, data: { sessionId: 'sess-pi-1' } };
      }
      return { type: 'response', command: String(command.type), success: true };
    });
    const onToolUse = vi.fn();
    const onToolResult = vi.fn();

    await executor.execute('inspect', { onToolUse, onToolResult });

    expect(onToolUse).toHaveBeenCalledTimes(1);
    expect(onToolUse).toHaveBeenCalledWith({ id: 'tool-current', name: 'Bash', input: { command: 'pwd' } });
    expect(onToolResult).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ content: [{ type: 'text', text: 'Documentation\nhttps://example.com/docs\nPublic excerpt' }] }, 'Documentation\nhttps://example.com/docs\nPublic excerpt'],
    [{ content: 'Web excerpt' }, 'Web excerpt'],
    [{ results: [{ title: 'Documentation', url: 'https://example.com/docs' }] }, '{"results":[{"title":"Documentation","url":"https://example.com/docs"}]}'],
  ])('preserves extension web results through the existing Pi result path (%j)', async (result, expected) => {
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        transport.emit({ type: 'tool_execution_start', toolCallId: 'web-extension', toolName: 'web_search', args: { query: 'docs' } });
        transport.emit({ type: 'tool_execution_end', toolCallId: 'web-extension', result, isError: false });
        transport.emit({ type: 'agent_settled' });
        return { type: 'response', command: 'prompt', success: true };
      }
      if (command.type === 'get_state') return { type: 'response', command: 'get_state', success: true, data: { sessionId: 'sess-pi-1' } };
      return { type: 'response', command: String(command.type), success: true };
    });
    const onToolResult = vi.fn();
    await executor.execute('look up docs', { onToolResult });
    expect(onToolResult).toHaveBeenCalledWith({ tool_use_id: 'web-extension', content: expected, is_error: false });
  });

  it.each([
    [{ description: 'Run unit tests', title: 'Test suite' }, { description: 'Run unit tests', title: 'Test suite' }],
    [{}, {}],
    [{ description: 42, title: [] }, {}],
  ])('preserves only explicit string call labels when mapping Pi arguments (%j)', async (labels, expected) => {
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        transport.emit({ type: 'tool_execution_start', toolCallId: 'tool-current', toolName: 'bash', args: { command: 'npm test', ...labels } });
        transport.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Done' } });
        transport.emit({ type: 'agent_settled' });
        return { type: 'response', command: 'prompt', success: true };
      }
      if (command.type === 'get_state') return { type: 'response', command: 'get_state', success: true, data: { sessionId: 'sess-pi-1' } };
      return { type: 'response', command: String(command.type), success: true };
    });
    const onToolUse = vi.fn();
    await executor.execute('inspect', { onToolUse });
    expect(onToolUse).toHaveBeenCalledWith({ id: 'tool-current', name: 'Bash', input: { command: 'npm test' }, ...expected });
  });

  it('pairs unique fallback tool ids when Pi omits toolCallId', async () => {
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        transport.emit({
          type: 'tool_execution_start',
          toolName: 'bash',
          args: { command: 'pwd' },
        });
        transport.emit({
          type: 'tool_execution_start',
          toolName: 'bash',
          args: { command: 'git status' },
        });
        transport.emit({
          type: 'tool_execution_end',
          toolName: 'bash',
          result: { content: [{ type: 'text', text: '/tmp' }] },
          isError: false,
        });
        transport.emit({
          type: 'tool_execution_end',
          toolName: 'bash',
          result: { content: [{ type: 'text', text: 'clean' }] },
          isError: false,
        });
        transport.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'done' } });
        transport.emit({ type: 'agent_settled' });
        return { type: 'response', command: 'prompt', success: true };
      }
      if (command.type === 'get_state') {
        return { type: 'response', command: 'get_state', success: true, data: { sessionId: 'sess-pi-1' } };
      }
      return { type: 'response', command: String(command.type), success: true };
    });
    const onToolUse = vi.fn();
    const onToolResult = vi.fn();

    await executor.execute('inspect', { onToolUse, onToolResult });

    expect(onToolUse).toHaveBeenCalledTimes(2);
    const ids = onToolUse.mock.calls.map(([tool]) => tool.id);
    expect(ids).toEqual(['pi-fallback-1', 'pi-fallback-2']);
    expect(onToolResult).toHaveBeenCalledTimes(2);
    expect(onToolResult.mock.calls.map(([result]) => result.tool_use_id)).toEqual(ids);
  });

  it('aborts an in-flight turn without waiting for agent_settled', async () => {
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        return { type: 'response', command: 'prompt', success: true };
      }
      if (command.type === 'get_state') {
        return { type: 'response', command: 'get_state', success: true, data: { sessionId: 'sess-pi-1' } };
      }
      return { type: 'response', command: String(command.type), success: true };
    });

    const running = executor.execute('long turn', {});
    await vi.waitFor(() => expect(transport.request).toHaveBeenCalledWith(expect.objectContaining({ type: 'prompt' })));
    await expect(executor.abort()).resolves.toBe(true);
    await expect(running).resolves.toMatchObject({ success: false, error: 'Aborted' });
    expect(transport.request).toHaveBeenCalledWith({ type: 'clear_queue' });
    expect(transport.request).toHaveBeenCalledWith({ type: 'abort' });
  });

  it('completes a timed-out turn when abort and process cleanup both fail', async () => {
    await executor.listModels();
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        return { type: 'response', command: 'prompt', success: true };
      }
      if (command.type === 'abort') throw new Error('Abort RPC failed');
      return { type: 'response', command: String(command.type), success: true };
    });
    const stop = vi.spyOn(transport, 'stop').mockRejectedValue(new Error('Pi RPC process exit could not be confirmed'));
    try {
      const result = executor.execute('long turn', { timeout: 10 });
      await expect(Promise.race([
        result,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed-out turn did not settle')), 250)),
      ])).resolves.toMatchObject({ success: false, error: expect.stringContaining('timed out') });
    } finally {
      stop.mockRestore();
    }
  });

  it('reports the inactivity deadline instead of Pi\'s raw abort text', async () => {
    await executor.listModels();
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        return { type: 'response', command: 'prompt', success: true };
      }
      if (command.type === 'abort') {
        // Real Pi aborts the provider request, persists an `aborted` assistant
        // message, settles the run, and only then answers the abort RPC.
        transport.emit({
          type: 'agent_end',
          willRetry: false,
          messages: [{ role: 'assistant', content: [], stopReason: 'aborted', errorMessage: 'Request aborted' }],
        });
        transport.emit({ type: 'agent_settled', aborted: true });
        return { type: 'response', command: 'abort', success: true };
      }
      return { type: 'response', command: String(command.type), success: true };
    });

    const result = await executor.execute('long turn', { inactivityTimeout: 250 });

    expect(result.success).toBe(false);
    expect(result.error).toContain('inactivity');
    expect(result.error).not.toContain('Request aborted');
  });

  it('keeps re-arming the inactivity watchdog while tool events keep arriving', async () => {
    await executor.listModels();
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        return { type: 'response', command: 'prompt', success: true };
      }
      return { type: 'response', command: String(command.type), success: true };
    });

    const running = executor.execute('long turn', { inactivityTimeout: 400 });
    // Tool activity outlasts the watchdog window several times over; the turn
    // must still finish instead of being killed by cumulative duration.
    for (let index = 0; index < 10; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      transport.emit({ type: 'tool_execution_start', toolCallId: `tool-${index}`, toolName: 'bash', args: { command: 'sleep 1' } });
      transport.emit({
        type: 'tool_execution_end',
        toolCallId: `tool-${index}`,
        toolName: 'bash',
        result: { content: [{ type: 'text', text: 'ok' }] },
        isError: false,
      });
    }
    transport.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'done' } });
    transport.emit({ type: 'agent_settled' });

    await expect(running).resolves.toMatchObject({ success: true, output: 'done' });
  });

  it('lets an executor default disable the inactivity watchdog', async () => {
    let quietTransport!: FakePiTransport;
    const quiet = new PiExecutor(new DirectoryGuard([home]), {
      initialWorkingDirectory: project,
      threadId: 'thread-pi-quiet',
      sessionBaseDir: path.join(home, '.remote-cli', 'pi-sessions'),
      inactivityTimeoutMs: 0,
      clientFactory: (launch) => {
        quietTransport = new FakePiTransport(launch);
        return quietTransport;
      },
    });
    let resolvePrompt!: (response: PiRpcResponse) => void;
    quietTransport.request.mockImplementation((command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        return new Promise<PiRpcResponse>((resolve) => { resolvePrompt = resolve; });
      }
      return Promise.resolve({ type: 'response', command: String(command.type), success: true });
    });

    const pending = quiet.execute('quiet task');
    await vi.waitFor(() => expect(resolvePrompt).toBeTypeOf('function'));
    expect((quiet as any).activeTurn.inactivityTimer).toBeUndefined();

    await quiet.abort();
    resolvePrompt({ type: 'response', command: 'prompt', success: true });
    await expect(pending).resolves.toMatchObject({ success: false, error: 'Aborted' });
    await quiet.destroy();
  });

  it('keeps the ten-minute default inactivity window', () => {
    expect((executor as any).inactivityTimeoutMs).toBe(10 * 60 * 1000);
  });

  it('does not let timeout: 0 disable the inactivity watchdog', async () => {
    let resolvePrompt!: (response: PiRpcResponse) => void;
    transport.request.mockImplementation((command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        return new Promise<PiRpcResponse>((resolve) => { resolvePrompt = resolve; });
      }
      return Promise.resolve({ type: 'response', command: String(command.type), success: true });
    });

    const pending = executor.execute('quiet task', { timeout: 0, inactivityTimeout: 80 });
    await vi.waitFor(() => expect(resolvePrompt).toBeTypeOf('function'));
    expect((executor as any).activeTurn.timeoutTimer).toBeUndefined();
    expect((executor as any).activeTurn.inactivityTimer).toBeDefined();

    await expect(pending).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining('inactivity'),
    });
  });

  it.each(['text', 'tool start', 'tool end'] as const)('extends the idle deadline on %s activity', async activity => {
    await executor.listModels();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let dispatched!: () => void;
    const prompt = new Promise<void>(resolve => { dispatched = resolve; });
    transport.request.mockImplementation(async command => {
      if (command.type === 'prompt') dispatched();
      return { type: 'response', command: String(command.type), success: true };
    });
    try {
      const run = executor.execute('wait for activity', { inactivityTimeout: 100 });
      await prompt;
      await vi.advanceTimersByTimeAsync(90);
      const events = {
        text: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '.' } },
        'tool start': { type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'bash', args: {} },
        'tool end': { type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'bash', result: { content: [] } },
      };
      transport.emit(events[activity]);
      await vi.advanceTimersByTimeAsync(99);
      expect(transport.request).not.toHaveBeenCalledWith({ type: 'abort' });
      await vi.advanceTimersByTimeAsync(1);
      await expect(run).resolves.toMatchObject({ success: false, error: expect.stringContaining('inactivity') });
    } finally { vi.useRealTimers(); }
  });

  it('keeps a positive timeout as one hard limit that events cannot extend', async () => {
    await executor.listModels();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let dispatched!: () => void;
    const prompt = new Promise<void>(resolve => { dispatched = resolve; });
    transport.request.mockImplementation(async command => {
      if (command.type === 'prompt') dispatched();
      return { type: 'response', command: String(command.type), success: true };
    });
    try {
      const running = executor.execute('long turn', { timeout: 120 });
      await prompt;
      await vi.advanceTimersByTimeAsync(119);
      transport.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '.' } });
      expect(transport.request).not.toHaveBeenCalledWith({ type: 'abort' });
      await vi.advanceTimersByTimeAsync(1);
      await expect(running).resolves.toMatchObject({ success: false, error: expect.stringContaining('hard time limit') });
    } finally { vi.useRealTimers(); }
  });

  it('ignores a non-finite hard timeout instead of arming an immediate deadline', async () => {
    let resolvePrompt!: (response: PiRpcResponse) => void;
    transport.request.mockImplementation((command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        return new Promise<PiRpcResponse>((resolve) => { resolvePrompt = resolve; });
      }
      return Promise.resolve({ type: 'response', command: String(command.type), success: true });
    });

    const pending = executor.execute('long turn', { timeout: Number.POSITIVE_INFINITY, inactivityTimeout: 0 });
    await vi.waitFor(() => expect(resolvePrompt).toBeTypeOf('function'));
    expect((executor as any).activeTurn.timeoutTimer).toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 50));
    const abortCalls = transport.request.mock.calls.filter(([command]) => (command as Record<string, unknown>).type === 'abort');
    expect(abortCalls).toHaveLength(0);

    await executor.abort();
    resolvePrompt({ type: 'response', command: 'prompt', success: true });
    await expect(pending).resolves.toMatchObject({ success: false, error: 'Aborted' });
  });

  it('starts a single abort when events arrive while the failure is still aborting', async () => {
    await executor.listModels();
    let resolveAbort!: (response: PiRpcResponse) => void;
    transport.request.mockImplementation((command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        return Promise.resolve({ type: 'response', command: 'prompt', success: true });
      }
      if (command.type === 'abort') {
        return new Promise<PiRpcResponse>((resolve) => { resolveAbort = resolve; });
      }
      return Promise.resolve({ type: 'response', command: String(command.type), success: true });
    });

    const running = executor.execute('long turn', { inactivityTimeout: 40 });
    await vi.waitFor(() => expect(transport.request).toHaveBeenCalledWith({ type: 'abort' }));
    transport.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'late' } });
    await new Promise((resolve) => setTimeout(resolve, 120));

    const abortCalls = transport.request.mock.calls.filter(([command]) => (command as Record<string, unknown>).type === 'abort');
    expect(abortCalls).toHaveLength(1);

    resolveAbort({ type: 'response', command: 'abort', success: true });
    await expect(running).resolves.toMatchObject({ success: false, error: expect.stringContaining('inactivity') });
  });

  it('does not abort a turn that already settled', async () => {

    await expect(executor.execute('quick turn', { inactivityTimeout: 40 }))
      .resolves.toMatchObject({ success: true });
    await new Promise((resolve) => setTimeout(resolve, 120));

    const abortCalls = transport.request.mock.calls.filter(([command]) => (command as Record<string, unknown>).type === 'abort');
    expect(abortCalls).toHaveLength(0);
  });

  it('does not send a second abort for an explicit abort during a claimed failure', async () => {
    await executor.listModels();
    let resolveAbort!: (response: PiRpcResponse) => void;
    transport.request.mockImplementation((command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        return Promise.resolve({ type: 'response', command: 'prompt', success: true });
      }
      if (command.type === 'abort') {
        return new Promise<PiRpcResponse>((resolve) => { resolveAbort = resolve; });
      }
      return Promise.resolve({ type: 'response', command: String(command.type), success: true });
    });

    const running = executor.execute('long turn', { inactivityTimeout: 30 });
    await vi.waitFor(() => expect(transport.request).toHaveBeenCalledWith({ type: 'abort' }));

    // Pi is still stopping the claimed turn, so /abort must wait rather than
    // release the turn early.
    let settled = false;
    void running.then(() => { settled = true; });
    let abortResolved = false;
    const aborting = executor.abort();
    void aborting.then(() => { abortResolved = true; });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(settled).toBe(false);
    expect(abortResolved).toBe(false);
    expect(executor.isBusy()).toBe(true);

    const abortCalls = transport.request.mock.calls.filter(([command]) => (command as Record<string, unknown>).type === 'abort');
    const queueCalls = transport.request.mock.calls.filter(([command]) => (command as Record<string, unknown>).type === 'clear_queue');
    expect(abortCalls).toHaveLength(1);
    expect(queueCalls).toHaveLength(0);

    resolveAbort({ type: 'response', command: 'abort', success: true });
    await expect(aborting).resolves.toBe(true);
    await expect(running).resolves.toMatchObject({ success: false, error: expect.stringContaining('inactivity') });
  });

  it('does not stop the next turn when a settled turn aborts late', async () => {
    await executor.listModels();
    let rejectAbort!: (error: Error) => void;
    let prompts = 0;
    transport.request.mockImplementation((command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        prompts += 1;
        transport.emit({ type: 'agent_start' });
        return Promise.resolve({ type: 'response', command: 'prompt', success: true });
      }
      if (command.type === 'abort') {
        return new Promise<PiRpcResponse>((_resolve, reject) => { rejectAbort = reject; });
      }
      return Promise.resolve({ type: 'response', command: String(command.type), success: true });
    });
    const stop = vi.spyOn(transport, 'stop');

    const first = executor.execute('first turn', { inactivityTimeout: 30 });
    await vi.waitFor(() => expect(transport.request).toHaveBeenCalledWith({ type: 'abort' }));
    // Pi settles its own aborted turn before the abort RPC answers, so the next
    // turn may legitimately start while this failure is still cleaning up.
    transport.emit({
      type: 'agent_end',
      willRetry: false,
      messages: [{ role: 'assistant', content: [], stopReason: 'aborted', errorMessage: 'Request aborted' }],
    });
    transport.emit({ type: 'agent_settled', aborted: true });
    await expect(first).resolves.toMatchObject({ success: false, error: expect.stringContaining('inactivity') });

    const second = executor.execute('second turn');
    await vi.waitFor(() => expect(prompts).toBe(2));
    rejectAbort(new Error('abort RPC timed out'));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(transport.running).toBe(true);
    expect(stop).not.toHaveBeenCalled();

    transport.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'second done' } });
    transport.emit({ type: 'agent_settled' });
    await expect(second).resolves.toMatchObject({ success: true, output: 'second done' });
    stop.mockRestore();
  });

  it('suspends the watchdog while waiting for a user answer and re-arms it on reply', async () => {
    let resolvePrompt!: (response: PiRpcResponse) => void;
    transport.request.mockImplementation((command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        return new Promise<PiRpcResponse>((resolve) => { resolvePrompt = resolve; });
      }
      return Promise.resolve({ type: 'response', command: String(command.type), success: true });
    });

    const pending = executor.execute('needs input', { inactivityTimeout: 60_000 });
    await vi.waitFor(() => expect(resolvePrompt).toBeTypeOf('function'));
    const armed = (executor as any).activeTurn.inactivityTimer;
    expect(armed).toBeDefined();

    transport.emit({ type: 'extension_ui_request', id: 'ui-1', method: 'select', title: 'Pick one', timeout: 60_000, options: [{ label: 'A', value: 'a' }] });
    expect(executor.isWaitingInput()).toBe(true);
    expect((executor as any).activeTurn.inactivityTimer).toBeUndefined();
    expect((executor as any).pendingUiExpiry).not.toBeNull();

    // Stray activity while the dialog is open must not restart the watchdog.
    transport.emit({ type: 'tool_execution_start', toolCallId: 'tool-wait', toolName: 'bash', args: { command: 'ls' } });
    expect((executor as any).activeTurn.inactivityTimer).toBeUndefined();

    expect(executor.sendInput('1')).toBe(true);
    expect((executor as any).pendingUiExpiry).toBeNull();
    expect((executor as any).activeTurn.inactivityTimer).toBeDefined();
    expect((executor as any).activeTurn.inactivityTimer).not.toBe(armed);

    // Fire-and-forget extension output is still Pi activity.
    const afterReply = (executor as any).activeTurn.inactivityTimer;
    transport.emit({ type: 'extension_ui_request', id: 'ui-2', method: 'notify', message: 'building' });
    expect((executor as any).activeTurn.inactivityTimer).not.toBe(afterReply);

    // A malformed request is not activity and must not re-arm anything.
    const afterNotify = (executor as any).activeTurn.inactivityTimer;
    transport.emit({ type: 'extension_ui_request', method: 'select' });
    expect((executor as any).activeTurn.inactivityTimer).toBe(afterNotify);

    await executor.abort();
    resolvePrompt({ type: 'response', command: 'prompt', success: true });
    await expect(pending).resolves.toMatchObject({ success: false, error: 'Aborted' });
  });

  it('does not duplicate cleanup when /abort is sent twice', async () => {
    await executor.listModels();
    let resolveAbort!: (response: PiRpcResponse) => void;
    transport.request.mockImplementation((command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        return Promise.resolve({ type: 'response', command: 'prompt', success: true });
      }
      if (command.type === 'abort') {
        return new Promise<PiRpcResponse>((resolve) => { resolveAbort = resolve; });
      }
      return Promise.resolve({ type: 'response', command: String(command.type), success: true });
    });

    const running = executor.execute('long turn');
    await vi.waitFor(() => expect(transport.request).toHaveBeenCalledWith(expect.objectContaining({ type: 'prompt' })));
    const first = executor.abort();
    await vi.waitFor(() => expect(transport.request).toHaveBeenCalledWith({ type: 'abort' }));
    const second = executor.abort();
    let secondResolved = false;
    void second.then(() => { secondResolved = true; });

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(secondResolved).toBe(false);
    const abortCalls = transport.request.mock.calls.filter(([command]) => (command as Record<string, unknown>).type === 'abort');
    expect(abortCalls).toHaveLength(1);

    resolveAbort({ type: 'response', command: 'abort', success: true });
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    await expect(running).resolves.toMatchObject({ success: false, error: 'Aborted' });
  });

  it('keeps a hard limit armed while a dialog waits and after the reply', async () => {
    await executor.listModels();
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        return { type: 'response', command: 'prompt', success: true };
      }
      return { type: 'response', command: String(command.type), success: true };
    });

    const running = executor.execute('long turn', { timeout: 150, inactivityTimeout: 0 });
    await vi.waitFor(() => expect((executor as any).activeTurn?.timeoutTimer).toBeDefined());

    transport.emit({ type: 'extension_ui_request', id: 'ui-hard', method: 'confirm', title: 'ok?' });
    const hardDeadline = (executor as any).activeTurn.timeoutTimer;
    expect(hardDeadline).toBeDefined();
    expect((executor as any).activeTurn.inactivityTimer).toBeUndefined();

    // Any Pi event during the dialog must not take the hard limit with it.
    transport.emit({ type: 'tool_execution_start', toolCallId: 'tool-dialog', toolName: 'bash', args: { command: 'ls' } });
    expect((executor as any).activeTurn.timeoutTimer).toBe(hardDeadline);
    expect(executor.sendInput('yes')).toBe(true);
    expect((executor as any).activeTurn.timeoutTimer).toBe(hardDeadline);

    await expect(running).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining('hard time limit'),
    });
  });

  it('resumes the watchdog after Pi resolves its own timed dialog', async () => {
    let resolvePrompt!: (response: PiRpcResponse) => void;
    transport.request.mockImplementation((command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        return new Promise<PiRpcResponse>((resolve) => { resolvePrompt = resolve; });
      }
      return Promise.resolve({ type: 'response', command: String(command.type), success: true });
    });

    const pending = executor.execute('needs input', { inactivityTimeout: 80 });
    await vi.waitFor(() => expect(resolvePrompt).toBeTypeOf('function'));
    transport.emit({
      type: 'extension_ui_request',
      id: 'ui-timed',
      method: 'select',
      title: 'Pick one',
      timeout: 30,
      options: [{ label: 'A', value: 'a' }],
    });
    expect(executor.isWaitingInput()).toBe(true);
    expect((executor as any).activeTurn.inactivityTimer).toBeUndefined();

    // Pi resolves that dialog itself and sends no event, so the turn must not
    // stay suspended for the rest of its life.
    await vi.waitFor(() => expect(executor.isWaitingInput()).toBe(false), { timeout: 500 });
    expect((executor as any).activeTurn.inactivityTimer).toBeDefined();

    await expect(pending).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining('inactivity'),
    });
  });

  it('does not abort a successor turn when an old /abort is still clearing the queue', async () => {
    await executor.listModels();
    let releaseQueue!: () => void;
    let prompts = 0;
    transport.request.mockImplementation((command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        prompts += 1;
        transport.emit({ type: 'agent_start' });
        return Promise.resolve({ type: 'response', command: 'prompt', success: true });
      }
      if (command.type === 'clear_queue') {
        return new Promise<PiRpcResponse>((resolve) => {
          releaseQueue = () => resolve({ type: 'response', command: 'clear_queue', success: true });
        });
      }
      return Promise.resolve({ type: 'response', command: String(command.type), success: true });
    });

    const first = executor.execute('first turn');
    await vi.waitFor(() => expect(prompts).toBe(1));
    const aborting = executor.abort();
    await vi.waitFor(() => expect(transport.request).toHaveBeenCalledWith({ type: 'clear_queue' }));

    // The first turn settles while the queue request is still pending.
    transport.emit({ type: 'agent_settled' });
    await expect(first).resolves.toMatchObject({ success: false, error: 'Aborted' });

    const second = executor.execute('second turn');
    await vi.waitFor(() => expect(prompts).toBe(2));
    releaseQueue();
    await expect(aborting).resolves.toBe(true);

    const abortCalls = transport.request.mock.calls.filter(([command]) => (command as Record<string, unknown>).type === 'abort');
    expect(abortCalls).toHaveLength(0);

    transport.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'second done' } });
    transport.emit({ type: 'agent_settled' });
    await expect(second).resolves.toMatchObject({ success: true, output: 'second done' });
  });

  it('cancels a dialog that is still open when the turn settles', async () => {
    await executor.listModels();
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        return { type: 'response', command: 'prompt', success: true };
      }
      return { type: 'response', command: String(command.type), success: true };
    });

    const running = executor.execute('turn');
    await vi.waitFor(() => expect(transport.request).toHaveBeenCalledWith(expect.objectContaining({ type: 'prompt' })));
    transport.emit({ type: 'extension_ui_request', id: 'ui-open', method: 'confirm', title: 'ok?' });
    expect(executor.isWaitingInput()).toBe(true);

    transport.emit({ type: 'agent_settled' });
    await expect(running).resolves.toMatchObject({ success: false });
    expect(transport.send).toHaveBeenCalledWith({ type: 'extension_ui_response', id: 'ui-open', cancelled: true });
    expect(executor.isWaitingInput()).toBe(false);
  });

  it('keeps Aborted when Pi reports its own aborted turn before answering', async () => {
    await executor.listModels();
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        return { type: 'response', command: 'prompt', success: true };
      }
      if (command.type === 'abort') {
        transport.emit({
          type: 'agent_end',
          willRetry: false,
          messages: [{ role: 'assistant', content: [], stopReason: 'aborted', errorMessage: 'Request aborted' }],
        });
        transport.emit({ type: 'agent_settled', aborted: true });
        // Real Pi streams those events before it answers the abort RPC, so let
        // the prompt handler observe them first.
        await new Promise((resolve) => { setImmediate(resolve); });
        return { type: 'response', command: 'abort', success: true };
      }
      return { type: 'response', command: String(command.type), success: true };
    });

    const running = executor.execute('long turn');
    await vi.waitFor(() => expect(transport.request).toHaveBeenCalledWith(expect.objectContaining({ type: 'prompt' })));
    await expect(executor.abort()).resolves.toBe(true);

    await expect(running).resolves.toMatchObject({ success: false, error: 'Aborted' });
  });

  it('settles an explicit abort even when process cleanup cannot confirm exit', async () => {
    await executor.listModels();
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        return { type: 'response', command: 'prompt', success: true };
      }
      if (command.type === 'abort') throw new Error('Abort RPC failed');
      return { type: 'response', command: String(command.type), success: true };
    });
    const stop = vi.spyOn(transport, 'stop').mockRejectedValue(new Error('Pi RPC process exit could not be confirmed'));
    try {
      const running = executor.execute('long turn');
      await vi.waitFor(() => expect(transport.request).toHaveBeenCalledWith(expect.objectContaining({ type: 'prompt' })));
      await expect(executor.abort()).rejects.toThrow('exit could not be confirmed');
      await expect(Promise.race([
        running,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Aborted turn did not settle')), 250)),
      ])).resolves.toMatchObject({ success: false, error: expect.stringContaining('exit could not be confirmed') });
    } finally {
      stop.mockRestore();
    }
  });

  it('starts a fresh Pi session after a working-directory change', async () => {
    const other = path.join(home, 'other');
    await fs.mkdir(other);
    await executor.execute('inspect', {});
    expect(transport.starts).toBe(1);
    expect(transport.running).toBe(true);

    await executor.setWorkingDirectory(other);
    expect(transport.running).toBe(false);
    expect(executor.getCurrentWorkingDirectory()).toBe(other);
    expect(executor.getSessionId()).toBeNull();
    expect(transport.launch.cwd).toBe(other);
    expect(transport.launch.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(transport.launch.sessionId).not.toBe('thread-pi');
    expect(transport.launch.sessionFile).toBeUndefined();
    await expect(fs.access(path.join(home, '.remote-cli', 'pi-sessions', 'thread-pi.json')))
      .rejects.toMatchObject({ code: 'ENOENT' });

    await executor.execute('inspect', {});
    expect(transport.starts).toBe(2);
    expect(transport.running).toBe(true);
    expect(transport.launch.cwd).toBe(other);
    expect(executor.getSessionId()).toBe('sess-pi-1');
  });

  it('surfaces extension_error on the active turn', async () => {
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({ type: 'agent_start' });
        transport.emit({
          type: 'extension_error',
          extensionPath: '/tmp/ext.ts',
          event: 'tool_call',
          error: 'extension exploded',
        });
        transport.emit({ type: 'agent_settled' });
        return { type: 'response', command: 'prompt', success: true };
      }
      if (command.type === 'get_last_assistant_text') {
        return { type: 'response', command: 'get_last_assistant_text', success: true, data: { text: '' } };
      }
      if (command.type === 'get_state') {
        return { type: 'response', command: 'get_state', success: true, data: { sessionId: 'sess-pi-1' } };
      }
      return { type: 'response', command: String(command.type), success: true };
    });

    const result = await executor.execute('hello', {});
    expect(result.success).toBe(false);
    expect(result.error).toContain('extension exploded');
  });

  it('writes the session pointer without leaving a temporary file', async () => {
    await executor.execute('inspect', {});
    const pointerDir = path.join(home, '.remote-cli', 'pi-sessions');
    const stored = JSON.parse(await fs.readFile(path.join(pointerDir, 'thread-pi.json'), 'utf8'));
    expect(stored).toMatchObject({ id: 'sess-pi-1', cwd: project });
    const leftovers = (await fs.readdir(pointerDir)).filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('lists Pi skills through get_commands instead of prompting the model', async () => {
    const result = await executor.execute('/skills', {});
    expect(result.success).toBe(true);
    expect(result.output).toContain('/skill:review');
    expect(transport.request).toHaveBeenCalledWith({ type: 'get_commands' });
    expect(transport.request).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'prompt' }));
  });

  it('forwards only slash commands advertised by Pi RPC', async () => {
    await expect(executor.execute('/skill:review', {})).resolves.toMatchObject({ success: true, output: 'done' });
    expect(transport.request).toHaveBeenCalledWith({ type: 'get_commands' });
    expect(transport.request).toHaveBeenCalledWith(expect.objectContaining({
      type: 'prompt',
      message: '/skill:review',
    }));

    transport.request.mockClear();
    const unsupported = await executor.execute('/settings', {});
    expect(unsupported.success).toBe(false);
    expect(unsupported.error).toContain('does not expose /settings');
    expect(transport.request).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'prompt' }));
  });

  it('relays select prompts through the mobile input flow when auto-approval is off', async () => {
    await executor.destroy();
    executor = new PiExecutor(new DirectoryGuard([home]), {
      initialWorkingDirectory: project,
      threadId: 'thread-pi',
      sessionBaseDir: path.join(home, '.remote-cli', 'pi-sessions'),
      autoApprove: false,
      clientFactory: (launch) => {
        transport = new FakePiTransport(launch);
        transport.request.mockImplementation(async (command: Record<string, unknown>) => {
          if (command.type === 'prompt') {
            transport.emit({
              type: 'extension_ui_request',
              id: 'ui-1',
              method: 'select',
              title: 'Allow dangerous command?',
              options: ['Allow', 'Block'],
            });
            await vi.waitFor(() => {
              expect(transport.send).toHaveBeenCalledWith(expect.objectContaining({
                type: 'extension_ui_response',
                id: 'ui-1',
              }));
            });
            transport.emit({ type: 'agent_start' });
            transport.emit({
              type: 'message_update',
              assistantMessageEvent: { type: 'text_delta', delta: 'ok' },
            });
            transport.emit({ type: 'agent_settled' });
            return { type: 'response', command: 'prompt', success: true };
          }
          if (command.type === 'get_state') {
            return { type: 'response', command: 'get_state', success: true, data: { sessionId: 'sess-pi-1' } };
          }
          return { type: 'response', command: String(command.type), success: true };
        });
        return transport;
      },
    });

    const running = executor.execute('choose', {});
    await vi.waitFor(() => expect(executor.isWaitingInput()).toBe(true));
    expect(transport.launch.approveProject).toBe(false);
    expect(executor.sendInput('   ')).toBe(false);
    expect(executor.isWaitingInput()).toBe(true);
    expect(executor.sendInput('2')).toBe(true);
    await expect(running).resolves.toMatchObject({ success: true, output: 'ok' });
    expect(transport.send).toHaveBeenCalledWith({
      type: 'extension_ui_response',
      id: 'ui-1',
      value: 'Block',
    });
  });

  it('renders nonstandard object select options without losing their values', async () => {
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({
          type: 'extension_ui_request',
          id: 'ui-object',
          method: 'select',
          title: 'Choose a mode',
          options: [
            { label: 'Preview', value: 'preview', description: 'Read-only inspection' },
            { label: 'Apply', value: 'apply', description: 'Modify files' },
          ],
        });
        await vi.waitFor(() => expect(transport.send).toHaveBeenCalledWith({
          type: 'extension_ui_response',
          id: 'ui-object',
          value: 'apply',
        }));
        transport.emit({ type: 'agent_start' });
        transport.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'applied' } });
        transport.emit({ type: 'agent_settled' });
        return { type: 'response', command: 'prompt', success: true };
      }
      if (command.type === 'get_state') {
        return { type: 'response', command: 'get_state', success: true, data: { sessionId: 'sess-pi-1' } };
      }
      return { type: 'response', command: String(command.type), success: true };
    });
    const chunks: string[] = [];

    const running = executor.execute('choose', { onStream: (chunk) => chunks.push(chunk) });
    await vi.waitFor(() => expect(executor.isWaitingInput()).toBe(true));
    expect(chunks.join('')).toContain('2. Apply — Modify files');
    expect(chunks.join('')).not.toContain('[object Object]');
    expect(executor.sendInput('Apply')).toBe(true);

    await expect(running).resolves.toMatchObject({ success: true, output: 'applied' });
  });

  it('relays extension confirmations even when project trust is enabled', async () => {
    transport.request.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === 'prompt') {
        transport.emit({
          type: 'extension_ui_request',
          id: 'ui-confirm',
          method: 'confirm',
          title: 'Clear the session?',
        });
        await vi.waitFor(() => expect(transport.send).toHaveBeenCalledWith({
          type: 'extension_ui_response',
          id: 'ui-confirm',
          cancelled: true,
        }));
        transport.emit({ type: 'agent_start' });
        transport.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'kept' } });
        transport.emit({ type: 'agent_settled' });
        return { type: 'response', command: 'prompt', success: true };
      }
      if (command.type === 'get_state') {
        return { type: 'response', command: 'get_state', success: true, data: { sessionId: 'sess-pi-1' } };
      }
      return { type: 'response', command: String(command.type), success: true };
    });

    const running = executor.execute('confirm', {});
    await vi.waitFor(() => expect(executor.isWaitingInput()).toBe(true));
    expect(executor.sendInput('no')).toBe(true);

    await expect(running).resolves.toMatchObject({ success: true, output: 'kept' });
    expect(transport.send).toHaveBeenCalledWith({
      type: 'extension_ui_response',
      id: 'ui-confirm',
      cancelled: true,
    });
  });

  it('marks an extension dialog pending before streaming its prompt', async () => {
    await executor.listModels();
    let resolvePrompt!: (response: PiRpcResponse) => void;
    transport.request.mockImplementation((command: Record<string, unknown>) => command.type === 'prompt'
      ? new Promise<PiRpcResponse>((resolve) => { resolvePrompt = resolve; })
      : Promise.resolve({ type: 'response', command: String(command.type), success: true }));
    const waiting: boolean[] = [];
    const pending = executor.execute('needs input', { onStream: () => { waiting.push(executor.isWaitingInput()); } });
    await vi.waitFor(() => expect(resolvePrompt).toBeTypeOf('function'));
    transport.emit({ type: 'extension_ui_request', id: 'ui-order', method: 'confirm', title: 'Proceed?' });
    expect(waiting).toEqual([true]);
    await executor.abort();
    resolvePrompt({ type: 'response', command: 'prompt', success: true });
    await pending;
  });

  it('cancels every reply-requiring extension dialog on an unattended run and keeps notifications', async () => {
    await executor.listModels();
    let resolvePrompt!: (response: PiRpcResponse) => void;
    transport.request.mockImplementation((command: Record<string, unknown>) => command.type === 'prompt'
      ? new Promise<PiRpcResponse>((resolve) => { resolvePrompt = resolve; })
      : Promise.resolve({ type: 'response', command: String(command.type), success: true }));
    const stream = vi.fn();
    const onUnattendedInputRequired = vi.fn();
    const pending = executor.execute('scheduled', { onStream: stream, onUnattendedInputRequired } as Parameters<typeof executor.execute>[1]);
    await vi.waitFor(() => expect(resolvePrompt).toBeTypeOf('function'));
    transport.emit({ type: 'extension_ui_request', id: 'ui-note', method: 'notify', message: 'still visible' });
    const dialogs = [['ui-confirm-u', 'confirm'], ['ui-select-u', 'select'], ['ui-input-u', 'input'], ['ui-editor-u', 'editor']] as const;
    for (const [id, method] of dialogs) {
      transport.emit({ type: 'extension_ui_request', id, method, title: 'Hidden question', options: [{ label: 'A', value: 'a' }] });
      expect(transport.send).toHaveBeenCalledWith({ type: 'extension_ui_response', id, cancelled: true });
      expect(executor.isWaitingInput()).toBe(false);
    }
    expect(onUnattendedInputRequired).toHaveBeenCalledTimes(1);
    expect(executor.sendInput('yes')).toBe(false);
    expect(stream.mock.calls.flat().join('')).toContain('still visible');
    expect(stream.mock.calls.flat().join('')).not.toContain('Hidden question');
    expect((executor as any).pendingUiExpiry).toBeNull();
    expect((executor as any).activeTurn.inactivityTimer).toBeDefined();
    resolvePrompt({ type: 'response', command: 'prompt', success: true });
    transport.emit({ type: 'agent_end', messages: [] });
    await pending;

    // An ordinary turn afterwards still waits for its human reply.
    let resolveNext!: (response: PiRpcResponse) => void;
    transport.request.mockImplementation((command: Record<string, unknown>) => command.type === 'prompt'
      ? new Promise<PiRpcResponse>((resolve) => { resolveNext = resolve; })
      : Promise.resolve({ type: 'response', command: String(command.type), success: true }));
    const next = executor.execute('ordinary');
    await vi.waitFor(() => expect(resolveNext).toBeTypeOf('function'));
    transport.emit({ type: 'extension_ui_request', id: 'ui-later', method: 'confirm', title: 'Later?' });
    expect(executor.isWaitingInput()).toBe(true);
    expect(executor.sendInput('yes')).toBe(true);
    await executor.abort();
    resolveNext({ type: 'response', command: 'prompt', success: true });
    await next;
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ClaudePersistentExecutor } from '../src/executor/ClaudePersistentExecutor';
import { DirectoryGuard } from '../src/security/DirectoryGuard';
import { EventEmitter } from 'events';
import os from 'os';
import path from 'path';

// Mock child_process
vi.mock('child_process', () => ({
  spawn: vi.fn(),
}));

// Mock fs for session file operations
vi.mock('fs', () => ({
  realpathSync: { native: (file: string) => file },
  default: {
    existsSync: vi.fn((file: any) => String(file).includes('claude-sandbox') ? false : true),  // Default to true for working directory checks
    readFileSync: vi.fn(() => JSON.stringify({ id: 'test-session' })),
    writeFileSync: vi.fn(),
    unlinkSync: vi.fn(),
    readdirSync: vi.fn(() => []),
    statSync: vi.fn(),
    mkdirSync: vi.fn(),
  },
  existsSync: vi.fn((file: any) => String(file).includes('claude-sandbox') ? false : true),  // Default to true for working directory checks
  readFileSync: vi.fn(() => JSON.stringify({ id: 'test-session' })),
  writeFileSync: vi.fn(),
  unlinkSync: vi.fn(),
  readdirSync: vi.fn(() => []),
  statSync: vi.fn(),
  mkdirSync: vi.fn(),
}));

import { spawn } from 'child_process';
import fs, * as fsModule from 'fs';

describe('ClaudePersistentExecutor', () => {
  let executor: ClaudePersistentExecutor;
  let directoryGuard: DirectoryGuard;
  const mockSpawn = spawn as any;
  const mockFs = fs as any;
  const mockFsModule = fsModule as any;
  let mockChildProcess: any;

  function setUpExecutor() {
    vi.useFakeTimers();
    vi.clearAllMocks();

    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    // Reset mock implementations
    mockFs.existsSync.mockReturnValue(true);  // Default: files and directories exist
    mockFsModule.existsSync.mockImplementation((file: any) => !String(file).includes('claude-sandbox'));
    mockFs.readFileSync.mockReturnValue('{}');  // Ordinary tests start a fresh session; resume cases opt in.

    directoryGuard = new DirectoryGuard(['~/test-project', './work']);

    // Mock spawn to return a mock child process
    mockChildProcess = new EventEmitter() as any;
    mockChildProcess.stdout = new EventEmitter();
    mockChildProcess.stderr = new EventEmitter();
    mockChildProcess.stdin = {
      write: vi.fn(),
      end: vi.fn(),
    };
    mockChildProcess.kill = vi.fn();
    mockChildProcess.pid = 12345;

    mockSpawn.mockReturnValue(mockChildProcess);

    executor = new ClaudePersistentExecutor(directoryGuard);
  }
  beforeEach(setUpExecutor);

  afterEach(async () => {
    if (!vi.isFakeTimers()) vi.useFakeTimers();
    try {
      const cleanup = executor.destroy();
      void cleanup.catch(() => undefined);
      // Drain the real stop protocol, including its rejection deadline, on the fake clock.
      await vi.advanceTimersByTimeAsync(9_000);
      await cleanup;
    } finally {
      vi.useRealTimers();
      vi.clearAllMocks();
    }
  });

  const advanceStartup = async (child = mockChildProcess, initializeGuard = true) => {
    child.stdin.writable = true;
    await vi.advanceTimersByTimeAsync(1_000);
    if (initializeGuard) {
      const packet = child.stdin.write.mock.calls.map(([line]: [string]) => JSON.parse(line))
        .find((frame: any) => frame.request?.subtype === 'initialize');
      if (packet) {
        child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'control_response', response: {
          subtype: 'success', request_id: packet.request_id, response: { models: [] },
        } }) + '\n'));
        await vi.advanceTimersByTimeAsync(0);
        const settings = JSON.parse(child.stdin.write.mock.calls.at(-1)[0]);
        expect(settings.request.subtype).toBe('get_settings');
        child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'control_response', response: {
          subtype: 'success', request_id: settings.request_id, response: { effective: { env: {} } },
        } }) + '\n'));
        await vi.advanceTimersByTimeAsync(0);
      }
    }
    expect(child.stdin.write).toHaveBeenCalled();
  };

  const readyExternalProcess = async (child: any) => {
    await vi.advanceTimersByTimeAsync(0);
    expect(mockSpawn).toHaveBeenCalled();
    expect(child.stdout.listenerCount('data')).toBeGreaterThan(0);
    expect(child.listenerCount('close')).toBeGreaterThan(0);
  };

  it('resolves task context after native initialization and before writing the user message', async () => {
    const resolvePrompt = vi.fn((id: string | null) => `Task for ${id}`);
    const running = executor.execute('fallback', { resolvePrompt });
    await vi.advanceTimersByTimeAsync(0);
    const emit = (message: object) => mockChildProcess.stdout.emit('data', Buffer.from(`${JSON.stringify(message)}\n`));
    emit({ type: 'system', subtype: 'init', session_id: 'resumed-worker' });
    await advanceStartup();
    expect(resolvePrompt).toHaveBeenCalledWith('resumed-worker');
    const sent = mockChildProcess.stdin.write.mock.calls.map(([line]: [string]) => JSON.parse(line));
    expect(sent.find((message: any) => message.type === 'user').message.content).toBe('Task for resumed-worker');
    emit({ type: 'result', subtype: 'success', result: 'Done', is_error: false });
    expect(await running).toMatchObject({ success: true });
    mockChildProcess.emit('exit', 0, null);
    mockChildProcess.emit('close', 0, null);
  });

  describe('initialization', () => {
    it.each(['nested', 'top-level'])('does not log raw %s tool-result content', async shape => {
      const onToolResult = vi.fn();
      const running = executor.execute('inspect synthetic output', { onToolResult });
      await vi.advanceTimersByTimeAsync(0);
      const emit = (message: object) => mockChildProcess.stdout.emit('data', Buffer.from(`${JSON.stringify(message)}\n`));
      emit({ type: 'system', subtype: 'init', session_id: 'synthetic-log-session' });
      await advanceStartup();
      const content = [{ type: 'tool_result', tool_use_id: 'log-tool', content: [
        { type: 'text', text: 'Visible output' },
        { type: 'image', source: { data: 'SYNTHETIC_HIDDEN_MEDIA' } },
        { type: 'thinking', text: 'SYNTHETIC_HIDDEN_THOUGHT' },
        { type: 'unknown', metadata: 'SYNTHETIC_HIDDEN_METADATA' },
      ] }];
      emit(shape === 'nested' ? { type: 'user', message: { role: 'user', content } } : { type: 'user', content });
      emit({ type: 'result', subtype: 'success', result: 'Done', is_error: false });
      await running;
      expect(onToolResult).toHaveBeenCalledWith({ tool_use_id: 'log-tool', content: 'Visible output', is_error: false });
      const logged = [console.log, console.warn, console.error].flatMap(fn => vi.mocked(fn).mock.calls).flat().join('\n');
      expect(logged).not.toMatch(/SYNTHETIC_HIDDEN_(?:MEDIA|THOUGHT|METADATA)/);
      mockChildProcess.emit('exit', 0, null);
      mockChildProcess.emit('close', 0, null);
    });

    it.each([
      ['native string', 'Saved chart.png', 'Saved chart.png'],
      ['text blocks', [{ type: 'text', text: 'Saved chart.png' }, { type: 'text', text: 'Second line' }], 'Saved chart.png\nSecond line'],
      ['mixed blocks', [null, 'ignored', { type: 'text', text: 'Visible output' },
        { type: 'image', source: { data: 'synthetic-base64', path: 'hidden.png' } },
        { type: 'thinking', text: 'Hidden reasoning' }, { type: 'text', text: 42 }], 'Visible output'],
      ['media only', [{ type: 'image', source: { data: 'synthetic-base64' } }], '(no content)'],
      ['unknown object', { text: 'Do not stringify this payload' }, '(no content)'],
      ['empty array', [], '(no content)'],
      ['null', null, '(no content)'],
      ['number', 42, '(no content)'],
    ])('normalizes %s tool results before invoking callbacks', async (_label, content, expected) => {
      const onToolResult = vi.fn();
      const running = executor.execute('inspect synthetic output', { onToolResult });
      await vi.advanceTimersByTimeAsync(0);
      const emit = (message: object) => mockChildProcess.stdout.emit('data', Buffer.from(`${JSON.stringify(message)}\n`));
      emit({ type: 'system', subtype: 'init', session_id: 'synthetic-tool-session' });
      await advanceStartup();
      emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'native-tool', content, is_error: true }] } });
      emit({ type: 'result', subtype: 'success', result: 'Done', is_error: false });
      await running;
      expect(onToolResult).toHaveBeenCalledWith({ tool_use_id: 'native-tool', content: expected, is_error: true });
      mockChildProcess.emit('exit', 0, null);
      mockChildProcess.emit('close', 0, null);
    });

    it('preserves native Claude WebSearch result text and its invocation identity', async () => {
      const onToolUse = vi.fn(), onToolResult = vi.fn();
      const running = executor.execute('look up docs', { onToolUse, onToolResult });
      await vi.advanceTimersByTimeAsync(0);
      expect(mockSpawn).toHaveBeenCalled();
      const emit = (message: object) => mockChildProcess.stdout.emit('data', Buffer.from(`${JSON.stringify(message)}\n`));
      emit({ type: 'system', subtype: 'init', session_id: 'web-test-session' });
      await advanceStartup();
      emit({ type: 'assistant', message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'web-native', name: 'WebSearch', input: { query: 'docs' } },
      ] } });
      const content = 'Documentation\nhttps://example.com/docs\nPublic excerpt';
      emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'web-native', content }] } });
      emit({ type: 'result', subtype: 'success', result: 'Done', is_error: false });
      await running;
      expect(onToolUse).toHaveBeenCalledWith({ id: 'web-native', name: 'WebSearch', input: { query: 'docs' } });
      expect(onToolResult).toHaveBeenCalledWith({ tool_use_id: 'web-native', content, is_error: false });
      mockChildProcess.emit('exit', 0, null);
      mockChildProcess.emit('close', 0, null);
    });

    it('captures native parent model reports without treating a subagent model as the coordinator model', async () => {
      expect(executor.getExecutionMetadata()).toMatchObject({ modelSource: 'default', effortSource: 'unknown' });
      expect(mockSpawn).not.toHaveBeenCalled();
      const running = executor.execute('metadata');
      await vi.advanceTimersByTimeAsync(0);
      expect(mockSpawn).toHaveBeenCalled();
      const emit = (message: object) => mockChildProcess.stdout.emit('data', Buffer.from(`${JSON.stringify(message)}\n`));
      emit({ type: 'system', subtype: 'init', session_id: 'metadata-session', model: 'native-parent' });
      expect(executor.getExecutionMetadata()).toMatchObject({ model: 'native-parent', modelSource: 'reported' });
      await advanceStartup();
      emit({ type: 'assistant', parent_tool_use_id: 'child-tool', message: { role: 'assistant', model: 'child-model', content: [] } });
      expect(executor.getExecutionMetadata().model).toBe('native-parent');
      emit({ type: 'assistant', message: { role: 'assistant', model: 'provider/resolved-parent', content: [] } });
      expect(executor.getExecutionMetadata()).toMatchObject({ model: 'provider/resolved-parent', modelSource: 'reported', effortSource: 'unknown' });
      emit({ type: 'result', subtype: 'success', result: 'Done', is_error: false });
      await running;
      mockChildProcess.emit('exit', 0, null);
      mockChildProcess.emit('close', 0, null);
    });

    it('drops the previous process model when a replacement does not report a model', async () => {
      const first = executor.execute('first');
      await advanceStartup();
      const emit = (message: object) => mockChildProcess.stdout.emit('data', Buffer.from(`${JSON.stringify(message)}\n`));
      emit({ type: 'system', subtype: 'init', session_id: 'first-session', model: 'previous-model' });
      emit({ type: 'result', subtype: 'success', result: 'Done' });
      await first;
      expect(executor.getExecutionMetadata()).toMatchObject({ model: 'previous-model', modelSource: 'reported' });
      mockChildProcess.emit('close', 0, null);
      mockChildProcess = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(), stderr: new EventEmitter(),
        stdin: { write: vi.fn(), end: vi.fn() }, kill: vi.fn(), pid: 12346,
      });
      mockSpawn.mockReturnValue(mockChildProcess);
      const second = executor.execute('second');
      await advanceStartup();
      emit({ type: 'system', subtype: 'init', session_id: 'second-session' });
      emit({ type: 'result', subtype: 'success', result: 'Done' });
      await second;
      try {
        expect(executor.getExecutionMetadata()).toMatchObject({ model: undefined, modelSource: 'default', effortSource: 'unknown' });
      } finally { mockChildProcess.emit('close', 0, null); }
    });

    it('should have default working directory', () => {
      expect(executor.getCurrentWorkingDirectory()).toBe(process.cwd());
    });

    it('should initialize with custom working directory', () => {
      const customDir = '~/test-project';
      const customExecutor = new ClaudePersistentExecutor(directoryGuard, customDir);
      const cwd = customExecutor.getCurrentWorkingDirectory();
      expect(cwd).toBe(path.join(os.homedir(), 'test-project'));
    });

    it('should fall back to process.cwd() if custom directory is invalid', () => {
      const invalidDir = path.parse(os.homedir()).root;
      const customExecutor = new ClaudePersistentExecutor(directoryGuard, invalidDir);
      const cwd = customExecutor.getCurrentWorkingDirectory();
      // Should fall back to process.cwd()
      expect(cwd).toBe(process.cwd());
    });
  });

  describe('working directory management', () => {
    it('sets an allowed tilde path to its absolute working directory', async () => {
      const safePath = '~/test-project';
      await executor.setWorkingDirectory(safePath);
      const cwd = executor.getCurrentWorkingDirectory();
      expect(cwd).toBe(path.join(os.homedir(), 'test-project'));
    });

    it('should throw error if path is not safe', async () => {
      const unsafePath = path.parse(os.homedir()).root;
      await expect(executor.setWorkingDirectory(unsafePath)).rejects.toThrow();
    });

  });

  describe('incremental text output', () => {
    const emit = (message: Record<string, unknown>) => {
      mockChildProcess.stdout.emit('data', Buffer.from(`${JSON.stringify(message)}\n`));
    };
    const stream = (event: Record<string, unknown>, parent: string | null = null) => {
      emit({ type: 'stream_event', event, parent_tool_use_id: parent });
    };
    const beginText = (id: string, index = 0, parent: string | null = null, text = '') => {
      stream({ type: 'message_start', message: { id } }, parent);
      stream({ type: 'content_block_start', index, content_block: { type: 'text', text } }, parent);
    };
    const delta = (text: string, index = 0, parent: string | null = null) => {
      stream({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } }, parent);
    };
    const assistant = (id: string, content: Record<string, unknown>[], parent: string | null = null) => {
      emit({ type: 'assistant', message: { id, role: 'assistant', content }, parent_tool_use_id: parent });
    };

    afterEach(() => {
      // Finish any turn left open by a failed assertion before closing the mock process.
      emit({ type: 'result', subtype: 'success' });
      mockChildProcess.emit('exit', 0, null);
      mockChildProcess.emit('close', 0, null);
    });

    it('streams only visible text and reports each redaction in mixed native output', async () => {
      const onStream = vi.fn();
      const onRedactedThinking = vi.fn();
      const onToolUse = vi.fn();
      const turn = executor.execute('Inspect the file', { onStream, onRedactedThinking, onToolUse });
      await advanceStartup();

      for (const content of ['encrypted-one', 'encrypted-two']) {
        emit({ type: 'redacted_thinking', content });
      }
      expect(onRedactedThinking).toHaveBeenCalledTimes(2);
      expect(onStream).not.toHaveBeenCalled();
      assistant('answer', [
        { type: 'text', text: 'Reading.' },
        { type: 'redacted_thinking', redacted_thinking: 'encrypted-block' },
        { type: 'tool_use', id: 'read', name: 'Read', input: { file_path: 'sample.txt' } },
        { type: 'redacted_thinking' },
        { type: 'text', text: 'Finished.' },
      ]);
      emit({ type: 'result', subtype: 'success' });

      await expect(turn).resolves.toMatchObject({ success: true });
      expect(onRedactedThinking.mock.calls).toEqual([[], [], [], []]);
      expect(onStream.mock.calls).toEqual([['Reading.'], ['Finished.']]);
      expect(onToolUse.mock.calls).toEqual([[expect.objectContaining({ name: 'Read', input: { file_path: 'sample.txt' } })]]);
    });

    it('notifies only for redaction content in the turn that registered the callback', async () => {
      const onRedactedThinking = vi.fn();
      const first = executor.execute('First turn', { onRedactedThinking });
      await advanceStartup();
      emit({ type: 'redacted_thinking' });
      expect(onRedactedThinking).not.toHaveBeenCalled();
      emit({ type: 'redacted_thinking', content: 'first-turn' });
      emit({ type: 'result', subtype: 'success' });
      await expect(first).resolves.toMatchObject({ success: true });
      expect(onRedactedThinking).toHaveBeenCalledTimes(1);

      emit({ type: 'redacted_thinking', content: 'late-frame' });
      const second = executor.execute('Next turn');
      await vi.advanceTimersByTimeAsync(0);
      emit({ type: 'redacted_thinking', content: 'second-turn' });
      assistant('next', [{ type: 'redacted_thinking', redacted_thinking: 'second-block' }]);
      emit({ type: 'result', subtype: 'success' });
      await expect(second).resolves.toMatchObject({ success: true });
      expect(onRedactedThinking).toHaveBeenCalledTimes(1);
    });

    it.each([
      { kind: 'session', stderr: 'Invalid session error', expected: /Session error occurred.*Invalid session error.*\/clear/s },
      { kind: 'authentication', stderr: 'authentication failed', expected: /Authentication error.*claude auth login/s },
      { kind: 'network', stderr: 'network failure', expected: /Network connection error.*internet connection/s },
      { kind: 'empty stderr', stderr: '', expected: /exited unexpectedly \(code: 7\).*try again.*\/clear/s },
      { kind: 'at the diagnostic limit', stderr: 'A'.repeat(500), expected: /exited with error \(code: 7\)\s+A{500}$/ },
      { kind: 'above the diagnostic limit', stderr: 'A'.repeat(500) + 'Z', expected: /exited with error \(code: 7\)\s+A{500}\.\.\.\(truncated\)$/ },
    ])('rejects a failed process with actionable $kind diagnostics', async ({ stderr, expected }) => {
      const turn = executor.execute('Run task');
      await advanceStartup();
      if (stderr) mockChildProcess.stderr.emit('data', Buffer.from(stderr));
      mockChildProcess.emit('exit', 7, null);
      mockChildProcess.emit('close', 7, null);
      await expect(turn).rejects.toThrow(expected);
    });

    it('releases chat admission on child close and resumes the original session on retry', async () => {
      const first = executor.execute('initial request');
      await advanceStartup();
      emit({ type: 'system', subtype: 'init', session_id: 'original-session' });
      mockChildProcess.stderr.emit('data', Buffer.from('network failure'));
      mockChildProcess.emit('exit', 7, null);
      mockChildProcess.emit('close', 7, null);
      await expect(first).rejects.toThrow(/network connection error/i);
      expect(executor.getSessionId()).toBe('original-session');
      expect(executor.isBusy()).toBe(false);

      mockChildProcess = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(), stderr: new EventEmitter(),
        stdin: { write: vi.fn(), end: vi.fn() }, kill: vi.fn(), pid: 12346,
      });
      mockSpawn.mockReturnValue(mockChildProcess);
      const retry = executor.execute('please continue');
      await advanceStartup();
      const args = mockSpawn.mock.calls.at(-1)[1];
      expect(args).toContain('--resume');
      expect(args[args.indexOf('--resume') + 1]).toBe('original-session');
      expect(mockChildProcess.stdin.write.mock.calls.map(([line]: [string]) => JSON.parse(line))
        .filter((packet: any) => packet.type === 'user').map((packet: any) => packet.message.content)).toEqual(['please continue']);
      assistant('reply', [{ type: 'text', text: 'Recovered answer' }]);
      emit({ type: 'result', subtype: 'success' });
      await expect(retry).resolves.toMatchObject({ success: true, output: 'Recovered answer' });
    });

    const modelDiagnostics = ['sdk', 'generate_session_title'].map(source => ({ source,
      diagnostic: `[claude-code:unrecognized_model] ${JSON.stringify({ model: 'custom-provider/model', query_source: source })}` }));

    it.each(modelDiagnostics)('omits fragmented $source diagnostics from streaming and results while retaining local logs', async ({ diagnostic }) => {
      const onStream = vi.fn();
      const result = executor.execute('Answer normally', { onStream });
      await vi.advanceTimersByTimeAsync(1000);
      mockChildProcess.stderr.emit('data', Buffer.from(diagnostic.slice(0, 20)));
      mockChildProcess.stderr.emit('data', Buffer.from(diagnostic.slice(20)));
      mockChildProcess.stderr.emit('data', Buffer.from('\nNative retry warning\n'));
      expect(onStream.mock.calls.map(([text]) => text).join('')).toBe('Native retry warning\n');
      expect(vi.mocked(console.error).mock.calls.flat().join('')).toContain(diagnostic.slice(20));
      assistant('answer', [{ type: 'text', text: 'Answer' }]);
      emit({ type: 'result', subtype: 'success' });
      expect(await result).toMatchObject({ success: true, output: 'Native retry warning\nAnswer' });
    });

    it.each(modelDiagnostics)('does not filter $source diagnostic text from the actual assistant answer', async ({ diagnostic }) => {
      const onStream = vi.fn();
      const result = executor.execute('Explain this diagnostic', { onStream });
      await vi.advanceTimersByTimeAsync(1000);
      assistant('answer', [{ type: 'text', text: diagnostic }]);
      emit({ type: 'result', subtype: 'success' });
      expect(await result).toMatchObject({ success: true, output: diagnostic });
      expect(onStream).toHaveBeenCalledWith(diagnostic);
    });

    it.each(modelDiagnostics.flatMap(record => ['error', 'result'].map(type => ({ ...record, type }))))('preserves a stdout $type API failure beside a $source diagnostic', async ({ type, diagnostic }) => {
      const onStream = vi.fn();
      const result = executor.execute('Make a request', { onStream }).catch(error => error);
      await vi.advanceTimersByTimeAsync(1000);
      const apiError = 'API Error: 429 {"error":{"type":"rate_limit_error","message":"Quota exhausted"}}';
      mockChildProcess.stderr.emit('data', Buffer.from(`${diagnostic}\n${apiError}\n`));
      emit(type === 'error' ? { type, content: apiError }
        : { type, subtype: 'error_during_execution', is_error: true, result: apiError });
      const error = await result;
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe(apiError);
      expect(onStream.mock.calls.map(([text]) => text).join('')).toContain(apiError);
      expect(onStream.mock.calls.map(([text]) => text).join('')).not.toContain('unrecognized_model');
    });

    it.each(modelDiagnostics)('keeps a failed process failed and preserves startup errors beside a $source diagnostic', async ({ diagnostic }) => {
      const onStream = vi.fn();
      const result = executor.execute('Fail safely', { onStream }).catch(error => error);
      await vi.advanceTimersByTimeAsync(1000);
      mockChildProcess.stderr.emit('data', Buffer.from(`${diagnostic}\nError: request failed\n`));
      mockChildProcess.stderr.emit('data', Buffer.from(diagnostic));
      mockChildProcess.emit('exit', 1, null);
      mockChildProcess.emit('close', 1, null);
      const error = await result;
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain('Error: request failed');
      expect(error.message).not.toContain('unrecognized_model');
      expect(onStream.mock.calls.map(([text]) => text).join('')).toBe('Error: request failed\n');
    });

    it('flushes a meaningful unterminated stderr tail after exit before closing the command', async () => {
      const onStream = vi.fn();
      const result = executor.execute('Fail safely', { onStream }).catch(error => error);
      await vi.advanceTimersByTimeAsync(1000);
      const meaningful = '[claude-code:unrecognized_model] {invalid JSON';
      mockChildProcess.stderr.emit('data', Buffer.from(meaningful));
      mockChildProcess.emit('exit', 1, null);
      mockChildProcess.stderr.emit('end');
      mockChildProcess.emit('close', 1, null);
      expect((await result).message).toContain(meaningful);
      expect(onStream.mock.calls.map(([text]) => text).join('')).toBe(meaningful);
    });

    it.each(['before', 'after'])('streams text before completion and deduplicates a final block received %s stream end', async (order) => {
      const onStream = vi.fn();
      const completed = vi.fn();
      const result = executor.execute('Explain the change', { onStream }).then(completed);
      await vi.advanceTimersByTimeAsync(1000);

      beginText('message-1', 1, null, 'Hel');
      delta('lo ', 1);
      delta('world', 1);
      stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Internal reasoning' } });
      emit({ type: 'system', subtype: 'status', status: 'compacting' });
      emit({ type: 'system', subtype: 'api_retry', attempt: 1, retry_delay_ms: 1000 });

      expect(onStream.mock.calls.map(([text]) => text)).toEqual(['Hel', 'lo ', 'world']);
      expect(completed).not.toHaveBeenCalled();
      if (order === 'after') stream({ type: 'message_stop' });
      assistant('message-1', [{ type: 'text', text: 'Hello world' }]);
      if (order === 'before') stream({ type: 'message_stop' });
      expect(onStream.mock.calls.map(([text]) => text).join('')).toBe('Hello world');

      emit({ type: 'result', subtype: 'success' });
      await result;
      expect(completed).toHaveBeenCalledWith(expect.objectContaining({ success: true, output: 'Hello world' }));
    });

    it('forwards only a native successful final-only response, never diagnostic buffer text', async () => {
      const onDisplayText = vi.fn();
      const pending = executor.execute('Produce a deliverable', { onDisplayText });
      await vi.advanceTimersByTimeAsync(1000);
      emit({ type: 'thinking', content: '[private](secret.txt "attachment")' });
      const response = '[Report](./report.md "attachment")';
      emit({ type: 'result', subtype: 'success', result: response });
      const result = await pending;
      expect(result.output).toContain('[private]');
      expect(onDisplayText.mock.calls.map(([text]) => text)).toEqual([response]);
    });

    it('preserves native subagent presentation without treating it as coordinator attachment intent', async () => {
      const onDisplayText = vi.fn(), onStream = vi.fn();
      const pending = executor.execute('Review', { onDisplayText, onStream });
      await vi.advanceTimersByTimeAsync(1000);
      const child = '[child](./child.go "attachment")';
      beginText('child-message', 0, 'task-tool', child.slice(0, 8));
      delta(child.slice(8), 0, 'task-tool');
      assistant('child-message', [{ type: 'text', text: child }], 'task-tool');
      emit({ type: 'assistant', parent_tool_use_id: 'task-tool', content: '[child](./other.go "attachment")' });
      assistant('main-message', [{ type: 'text', text: '[Report](./report.md "attachment")' }]);
      emit({ type: 'result', subtype: 'success', result: 'Repeated final report' });
      await pending;
      expect(onStream.mock.calls.map(([text]) => text).join('')).toContain(child);
      expect(onDisplayText.mock.calls.map(([text]) => text)).toEqual(['[Report](./report.md "attachment")']);
    });

    it('sends only assistant response text to the display-only callback', async () => {
      const onStream = vi.fn();
      const onDisplayText = vi.fn();
      const result = executor.execute('Inspect', { onStream, onDisplayText });
      await vi.advanceTimersByTimeAsync(1000);

      emit({ type: 'thinking', content: 'Private legacy thinking' });
      beginText('message-1');
      stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Private stream thinking' } });
      delta('Public answer');
      emit({ type: 'result', subtype: 'success' });

      await result;
      expect(onStream).toHaveBeenCalledWith('Private legacy thinking');
      expect(onDisplayText.mock.calls.map(([text]) => text)).toEqual(['Public answer']);
    });

    it('keeps interleaved messages distinct and preserves text without streaming events', async () => {
      const onStream = vi.fn();
      const result = executor.execute('Review the changes', { onStream });
      await vi.advanceTimersByTimeAsync(1000);

      beginText('main-message');
      delta('Same');
      beginText('child-message', 0, 'task-tool');
      delta('Same', 0, 'task-tool');
      assistant('child-message', [{ type: 'text', text: 'Same' }], 'task-tool');
      assistant('main-message', [{ type: 'text', text: 'Same' }]);
      // A second block may repeat the first block's text within the same message.
      stream({ type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } });
      delta('Same', 2);
      assistant('main-message', [{ type: 'text', text: 'Same' }]);
      assistant('unstreamed-message', [{ type: 'text', text: 'Same' }]);
      // If only a prefix arrived incrementally, preserve the rest of the final block.
      beginText('partial-message');
      delta('Part');
      assistant('partial-message', [{ type: 'text', text: 'Partial text' }]);
      emit({ type: 'result', subtype: 'success' });

      expect(onStream.mock.calls.map(([text]) => text)).toEqual(['Same', 'Same', 'Same', 'Same', 'Part', 'ial text']);
      await expect(result).resolves.toMatchObject({ success: true, output: 'SameSameSameSamePartial text' });

      const nextStream = vi.fn();
      const next = executor.execute('Continue', { onStream: nextStream });
      assistant('next-message', [{ type: 'text', text: 'Same' }]);
      emit({ type: 'result', subtype: 'success' });
      await expect(next).resolves.toMatchObject({ success: true, output: 'Same' });
      expect(nextStream).toHaveBeenCalledTimes(1);
      expect(nextStream).toHaveBeenCalledWith('Same');
    });

    it('keeps tool callbacks and plan text in order without duplicating streamed text', async () => {
      const events: string[] = [];
      const onPlanMode = vi.fn((text: string) => events.push(`plan:${text}`));
      const result = executor.execute('Plan the change', {
        onStream: (text) => events.push(`text:${text}`),
        onToolUse: (tool) => events.push(`tool:${tool.name}`),
        onPlanMode,
      });
      await vi.advanceTimersByTimeAsync(1000);

      assistant('enter-plan', [{ type: 'tool_use', id: 'enter', name: 'EnterPlanMode', input: {} }]);
      beginText('plan-message');
      delta('Step 1.');
      assistant('plan-message', [{ type: 'text', text: 'Step 1.' }]);
      stream({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'read', name: 'Read' } });
      stream({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"file_path":' } });
      assistant('plan-message', [{ type: 'tool_use', id: 'read', name: 'Read', input: { file_path: 'README.md' } }]);
      assistant('exit-plan', [{ type: 'tool_use', id: 'exit', name: 'ExitPlanMode', input: {} }]);
      emit({ type: 'result', subtype: 'success' });

      expect(events).toEqual(['text:Step 1.', 'tool:Read', 'plan:Step 1.']);
      expect(onPlanMode).toHaveBeenCalledTimes(1);
      expect(onPlanMode).toHaveBeenCalledWith('Step 1.');
      await expect(result).resolves.toMatchObject({ success: true, output: 'Step 1.' });
    });
  });

  describe('process startup', () => {
    it('waits for the full liveness boundary before dispatching and accepts delayed stdout', async () => {
      const resolved = vi.fn();
      const running = executor.execute('Synthetic startup ordering');
      void running.then(resolved, () => undefined);
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(mockChildProcess.stdin.write).not.toHaveBeenCalled();
      mockChildProcess.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', subtype: 'success' }) + '\n'));
      await vi.advanceTimersByTimeAsync(0);
      expect(resolved).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(mockChildProcess.stdin.write).toHaveBeenCalledTimes(1);
      expect(JSON.parse(mockChildProcess.stdin.write.mock.calls[0][0]).message.content).toBe('Synthetic startup ordering');
      setTimeout(() => {
        mockChildProcess.stdout.emit('data', Buffer.from(JSON.stringify({
          type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Synthetic delayed result' }] },
        }) + '\n'));
        mockChildProcess.stdout.emit('data', Buffer.from(JSON.stringify({
          type: 'result', subtype: 'success', result: 'Synthetic delayed result',
        }) + '\n'));
      }, 1);
      expect(resolved).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await running).toMatchObject({ success: true, output: 'Synthetic delayed result' });
      mockChildProcess.emit('exit', 0, null);
      mockChildProcess.emit('close', 0, null);
    });

    it('should return error if working directory does not exist', async () => {
      // Set working directory to a safe path
      await executor.setWorkingDirectory('~/test-project');

      // Mock fs.existsSync to return false for the working directory check
      // but true for session file checks
      let callCount = 0;
      mockFs.existsSync.mockImplementation((path: string) => {
        callCount++;
        // First call is for session file check, return false (no session file)
        if (callCount === 1) {
          return false;
        }
        // Second call is for working directory validation in startProcess, return false
        return false;
      });
      mockFsModule.existsSync.mockReturnValue(false);

      // Execute a command - should fail gracefully without crashing
      const result = await executor.execute('test command');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Working directory no longer exists');
      expect(mockSpawn).not.toHaveBeenCalled();
    });
  });

  describe('cleanup', () => {
    it('allows repeated destruction and rejects subsequent execution', async () => {
      await executor.destroy();
      await executor.destroy();
      const result = await executor.execute('test command');

      expect(result.success).toBe(false);
      expect(result.error).toContain('destroyed');
    });
  });

  describe('session resumption', () => {
    it('should handle non-existent session ID gracefully', async () => {
      // Mock a session file with a non-existent session ID
      const nonExistentSessionId = 'non-existent-session-id-12345';

      // Setup mocks to allow reading session file AND ensure working directory exists
      let existsCallCount = 0;
      mockFs.existsSync.mockImplementation((path: string) => {
        existsCallCount++;
        // First call: check for session file (return true - session file exists)
        if (existsCallCount === 1) {
          return true;
        }
        // Second call: check working directory exists before starting process (return true)
        return true;
      });

      mockFs.readFileSync.mockReturnValue(JSON.stringify({ id: nonExistentSessionId }));

      // Create a new executor that will load the non-existent session
      const testExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project');

      // Verify the session ID was loaded
      expect(testExecutor.getSessionId()).toBe(nonExistentSessionId);

      // Mock spawn to simulate Claude CLI error when resuming non-existent session
      const mockErrorProcess = new EventEmitter() as any;
      mockErrorProcess.stdout = new EventEmitter();
      mockErrorProcess.stderr = new EventEmitter();
      mockErrorProcess.stdin = {
        write: vi.fn(),
        end: vi.fn(),
      };
      mockErrorProcess.kill = vi.fn();
      mockErrorProcess.pid = 99999;

      mockSpawn.mockReturnValue(mockErrorProcess);

      // Execute a command - this should trigger process start with --resume
      const executePromise = testExecutor.execute('test command');

      // Wait for process to start
      await advanceStartup(mockErrorProcess);

      // Verify spawn was called with --resume and the non-existent session ID
      expect(mockSpawn).toHaveBeenCalledWith(
        'claude',
        expect.arrayContaining(['--resume', nonExistentSessionId]),
        expect.any(Object)
      );

      // Simulate Claude CLI error output on stderr
      const errorMessage = 'Error: Session not found: non-existent-session-id-12345\nPlease check your session ID or start a new session.\n';
      mockErrorProcess.stderr.emit('data', Buffer.from(errorMessage));

      // Simulate process exit with error code (this triggers the error handling)
      // Emit both 'exit' and 'close' - 'close' fires after all stdio streams close
      mockErrorProcess.emit('exit', 1, null);
      mockErrorProcess.emit('close', 1, null);

      // The execution should be rejected with a user-friendly error about session not found
      await expect(executePromise).rejects.toThrow(/Session not found.*previous session may have expired.*start a fresh session.*\/clear/s);

      // Cleanup
      await testExecutor.destroy();
    });

    it('should start fresh session if session file does not exist', async () => {
      // Setup mocks: session file doesn't exist, but working directory does
      let existsCallCount = 0;
      mockFs.existsSync.mockImplementation((path: string) => {
        existsCallCount++;
        // First call: check for session file (return false - no session file)
        if (existsCallCount === 1) {
          return false;
        }
        // Second call: check working directory exists (return true)
        return true;
      });

      // Create a new executor
      const testExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project');

      // Session ID should be null since no session file exists
      expect(testExecutor.getSessionId()).toBeNull();

      // Mock a fresh child process for this test
      const freshMockProcess = new EventEmitter() as any;
      freshMockProcess.stdout = new EventEmitter();
      freshMockProcess.stderr = new EventEmitter();
      freshMockProcess.stdin = {
        write: vi.fn(),
        end: vi.fn(),
      };
      freshMockProcess.kill = vi.fn();
      freshMockProcess.pid = 88888;

      mockSpawn.mockReturnValue(freshMockProcess);

      // Execute a command
      const executePromise = testExecutor.execute('test command');

      // Wait for process to start
      await advanceStartup(freshMockProcess);

      // Verify spawn was called WITHOUT --resume flag
      const spawnCalls = mockSpawn.mock.calls;
      const lastCall = spawnCalls[spawnCalls.length - 1];
      expect(lastCall).toBeDefined();
      expect(lastCall[0]).toBe('claude');
      expect(lastCall[1]).not.toContain('--resume');
      expect(lastCall[2].env).toMatchObject({ CLAUDECODE: '', CLAUDE_CODE: '' });

      // Simulate successful process initialization
      freshMockProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'new-session-12345',
        cwd: '/home/user/test-project'
      }) + '\n'));

      // Simulate result message
      freshMockProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'Command executed successfully',
        is_error: false
      }) + '\n'));

      const result = await executePromise;
      expect(result.success).toBe(true);
      expect(testExecutor.getSessionId()).toBe('new-session-12345');

      // Simulate process exit before cleanup to prevent timeout
      // Emit both 'exit' and 'close' - 'close' fires after all stdio streams close
      freshMockProcess.emit('exit', 0, null);
      freshMockProcess.emit('close', 0, null);

      // Flush asynchronous exit handling without a wall-clock delay
      await vi.advanceTimersByTimeAsync(0);

      // Cleanup
      await testExecutor.destroy();
    }, 10000);

    it('should resume existing valid session after destroy and recreate', async () => {
      // Step 1: First executor, no session file yet
      let existsCallCount = 0;
      mockFs.existsSync.mockImplementation(() => {
        existsCallCount++;
        // First call: session file check on init (not found)
        if (existsCallCount === 1) return false;
        // Subsequent calls: working directory exists
        return true;
      });

      const firstExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project');
      expect(firstExecutor.getSessionId()).toBeNull();

      const firstProcess = new EventEmitter() as any;
      firstProcess.stdout = new EventEmitter();
      firstProcess.stderr = new EventEmitter();
      firstProcess.stdin = { write: vi.fn(), end: vi.fn() };
      firstProcess.kill = vi.fn();
      firstProcess.pid = 11111;
      mockSpawn.mockReturnValue(firstProcess);

      const firstExecutePromise = firstExecutor.execute('echo "first"');
      await advanceStartup(firstProcess);

      // Simulate session init with a session ID
      firstProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'saved-session-abc123',
        cwd: '/home/user/test-project',
      }) + '\n'));

      firstProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'first command',
        is_error: false,
      }) + '\n'));

      const firstResult = await firstExecutePromise;
      expect(firstResult.success).toBe(true);
      expect(firstExecutor.getSessionId()).toBe('saved-session-abc123');

      // Simulate clean exit
      firstProcess.emit('exit', 0, null);
      firstProcess.emit('close', 0, null);
      await vi.advanceTimersByTimeAsync(0);
      await firstExecutor.destroy();

      // Step 2: Second executor, session file exists with saved ID
      existsCallCount = 0;
      mockFs.existsSync.mockImplementation(() => {
        existsCallCount++;
        // First call: session file check (found)
        if (existsCallCount === 1) return true;
        return true;
      });
      mockFs.readFileSync.mockReturnValue(JSON.stringify({ id: 'saved-session-abc123' }));

      const secondExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project');

      // Verify session ID was loaded from file
      expect(secondExecutor.getSessionId()).toBe('saved-session-abc123');

      const secondProcess = new EventEmitter() as any;
      secondProcess.stdout = new EventEmitter();
      secondProcess.stderr = new EventEmitter();
      secondProcess.stdin = { write: vi.fn(), end: vi.fn() };
      secondProcess.kill = vi.fn();
      secondProcess.pid = 22222;
      mockSpawn.mockReturnValue(secondProcess);

      const secondExecutePromise = secondExecutor.execute('echo "second"');
      await advanceStartup(secondProcess);

      // Verify spawn was called with --resume and the saved session ID
      expect(mockSpawn).toHaveBeenCalledWith(
        'claude',
        expect.arrayContaining(['--resume', 'saved-session-abc123']),
        expect.any(Object)
      );

      secondProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'saved-session-abc123',
        cwd: '/home/user/test-project',
      }) + '\n'));

      secondProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'second command',
        is_error: false,
      }) + '\n'));

      const secondResult = await secondExecutePromise;
      expect(secondResult.success).toBe(true);
      expect(secondExecutor.getSessionId()).toBe('saved-session-abc123');

      secondProcess.emit('exit', 0, null);
      secondProcess.emit('close', 0, null);
      await vi.advanceTimersByTimeAsync(0);
      await secondExecutor.destroy();
    }, 10000);
  });

  describe('compact()', () => {
    beforeEach(() => mockFs.readFileSync.mockReturnValue(JSON.stringify({ id: 'test-session' })));
    it('should resolve immediately when no active session exists', async () => {
      mockFs.existsSync.mockReturnValue(false);
      const noSessionExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project');

      const result = await noSessionExecutor.compact();

      expect(result.success).toBe(true);
      expect(result.output).toContain('No active session');
      await noSessionExecutor.destroy();
    });

    it('should send /compact as a slash command to stdin', async () => {
      const testExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project');

      const freshProcess = new EventEmitter() as any;
      freshProcess.stdout = new EventEmitter();
      freshProcess.stderr = new EventEmitter();
      freshProcess.stdin = { write: vi.fn(), end: vi.fn() };
      freshProcess.kill = vi.fn();
      freshProcess.pid = 99999;
      mockSpawn.mockReturnValue(freshProcess);

      // Start compact (which will spawn process and queue the command)
      const compactPromise = testExecutor.compact();

      // Wait for process to start
      await advanceStartup(freshProcess);

      // Simulate process init
      freshProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'compact-session',
        cwd: '/home/user/test-project',
      }) + '\n'));

      // Verify stdin received a message with isSlashCommand: true
      expect(freshProcess.stdin.write).toHaveBeenCalled();
      const writtenArg = freshProcess.stdin.write.mock.calls.find(([line]: [string]) => JSON.parse(line).type === 'user')[0] as string;
      const parsed = JSON.parse(writtenArg.trim());
      expect(parsed.isSlashCommand).toBe(true);
      expect(parsed.message.content).toBe('/compact');

      // Simulate successful result
      freshProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'Conversation compacted.',
        is_error: false,
      }) + '\n'));

      const result = await compactPromise;
      expect(result.success).toBe(true);

      freshProcess.emit('exit', 0, null);
      freshProcess.emit('close', 0, null);
      await vi.advanceTimersByTimeAsync(0);
      await testExecutor.destroy();
    }, 10000);

    it('should resolve with error when compact fails', async () => {
      const testExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project');

      const freshProcess = new EventEmitter() as any;
      freshProcess.stdout = new EventEmitter();
      freshProcess.stderr = new EventEmitter();
      freshProcess.stdin = { write: vi.fn(), end: vi.fn() };
      freshProcess.kill = vi.fn();
      freshProcess.pid = 77777;
      mockSpawn.mockReturnValue(freshProcess);

      const compactPromise = testExecutor.compact();

      await advanceStartup(freshProcess);

      freshProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'compact-fail-session',
        cwd: '/home/user/test-project',
      }) + '\n'));

      // Simulate error result
      freshProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'result',
        subtype: 'error',
        result: 'Compaction failed: internal error',
        is_error: true,
      }) + '\n'));

      await expect(compactPromise).rejects.toThrow('Compaction failed');

      freshProcess.emit('exit', 0, null);
      freshProcess.emit('close', 0, null);
      await vi.advanceTimersByTimeAsync(0);
      await testExecutor.destroy();
    }, 10000);
  });

  describe('model selection', () => {
    it('passes --model to spawn args when constructed with a model', async () => {
      const freshMockProcess = new EventEmitter() as any;
      freshMockProcess.stdout = new EventEmitter();
      freshMockProcess.stderr = new EventEmitter();
      freshMockProcess.stdin = { write: vi.fn(), end: vi.fn() };
      freshMockProcess.kill = vi.fn();
      freshMockProcess.pid = 66666;
      mockSpawn.mockReturnValue(freshMockProcess);

      const modelExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project', 'thread-1', 'opus');

      const executePromise = modelExecutor.execute('hello');
      await advanceStartup(freshMockProcess);

      expect(mockSpawn).toHaveBeenCalledWith(
        'claude',
        expect.arrayContaining(['--model', 'opus']),
        expect.any(Object)
      );

      freshMockProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'opus-session',
        cwd: '/home/user/test-project',
      }) + '\n'));
      freshMockProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'hi',
        is_error: false,
      }) + '\n'));

      await executePromise;
      freshMockProcess.emit('exit', 0, null);
      freshMockProcess.emit('close', 0, null);
      await vi.advanceTimersByTimeAsync(0);
      await modelExecutor.destroy();
    }, 10000);

    it('does not add --model to spawn args when no model is configured', async () => {
      const freshMockProcess = new EventEmitter() as any;
      freshMockProcess.stdout = new EventEmitter();
      freshMockProcess.stderr = new EventEmitter();
      freshMockProcess.stdin = { write: vi.fn(), end: vi.fn() };
      freshMockProcess.kill = vi.fn();
      freshMockProcess.pid = 77777;
      mockSpawn.mockReturnValue(freshMockProcess);

      const noModelExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project');

      const executePromise = noModelExecutor.execute('hello');
      await advanceStartup(freshMockProcess);

      const spawnCalls = mockSpawn.mock.calls;
      const lastCall = spawnCalls[spawnCalls.length - 1];
      expect(lastCall[1]).not.toContain('--model');

      freshMockProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'no-model-session',
        cwd: '/home/user/test-project',
      }) + '\n'));
      freshMockProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'hi',
        is_error: false,
      }) + '\n'));

      await executePromise;
      freshMockProcess.emit('exit', 0, null);
      freshMockProcess.emit('close', 0, null);
      await vi.advanceTimersByTimeAsync(0);
      await noModelExecutor.destroy();
    }, 10000);
  });

  describe('setModel()', () => {
    it('refuses an unsupported live model control without stopping the process', async () => {
      const testExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project');

      const freshProcess = new EventEmitter() as any;
      freshProcess.stdout = new EventEmitter();
      freshProcess.stderr = new EventEmitter();
      freshProcess.stdin = {
        write: vi.fn(),
        end: vi.fn(() => freshProcess.emit('close', 0, null)),
      };
      freshProcess.kill = vi.fn(() => freshProcess.emit('close', 0, null));
      freshProcess.pid = 44444;
      mockSpawn.mockReturnValue(freshProcess);

      // Start a command to spawn process
      const execPromise = testExecutor.execute('hello');
      await advanceStartup(freshProcess);

      freshProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'model-session',
        cwd: '/home/user/test-project',
      }) + '\n'));
      freshProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'hello response',
        is_error: false,
      }) + '\n'));
      await execPromise;

      freshProcess.stdin.write.mockClear();

      freshProcess.stdin.write.mockImplementation((line: string) => {
        const request = JSON.parse(line);
        queueMicrotask(() => freshProcess.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'control_response',
          response: { subtype: 'success', request_id: request.request_id, response: { models: [] } } }) + '\n')));
      });
      const result = await testExecutor.setModel('opus');
      expect(result.success).toBe(false);
      expect(result.error).toContain('retained');
      expect(JSON.parse(freshProcess.stdin.write.mock.calls[0][0]).request.subtype).toBe('initialize');
      expect(freshProcess.stdin.end).not.toHaveBeenCalled();

      await testExecutor.destroy();
    }, 10000);

    it('includes --model in spawn args for the next process start after setModel', async () => {
      const testExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project');

      const setResult = await testExecutor.setModel('haiku');
      expect(setResult.success).toBe(true);

      const freshProcess = new EventEmitter() as any;
      freshProcess.stdout = new EventEmitter();
      freshProcess.stderr = new EventEmitter();
      freshProcess.stdin = {
        write: vi.fn(),
        end: vi.fn(() => freshProcess.emit('close', 0, null)),
      };
      freshProcess.kill = vi.fn(() => freshProcess.emit('close', 0, null));
      freshProcess.pid = 55555;
      mockSpawn.mockReturnValue(freshProcess);

      const execPromise = testExecutor.execute('test');
      await advanceStartup(freshProcess);

      expect(mockSpawn).toHaveBeenCalledWith(
        'claude',
        expect.arrayContaining(['--model', 'haiku']),
        expect.any(Object)
      );

      freshProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'haiku-session',
        cwd: '/home/user/test-project',
      }) + '\n'));
      freshProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'done',
        is_error: false,
      }) + '\n'));

      await execPromise;
      await testExecutor.destroy();
    }, 10000);

    it('clearModel refuses an unsupported live host without clearing its configured model', async () => {
      const testExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project', undefined, 'opus');

      const freshProcess = new EventEmitter() as any;
      freshProcess.stdout = new EventEmitter();
      freshProcess.stderr = new EventEmitter();
      freshProcess.stdin = {
        write: vi.fn(),
        end: vi.fn(() => freshProcess.emit('close', 0, null)),
      };
      freshProcess.kill = vi.fn(() => freshProcess.emit('close', 0, null));
      freshProcess.pid = 66666;
      mockSpawn.mockReturnValue(freshProcess);

      const execPromise = testExecutor.execute('init');
      await advanceStartup(freshProcess);

      freshProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 's1',
        cwd: '/home/user/test-project',
      }) + '\n'));
      freshProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'ok',
        is_error: false,
      }) + '\n'));
      await execPromise;

      freshProcess.stdin.write.mockImplementation((line: string) => {
        const request = JSON.parse(line);
        queueMicrotask(() => freshProcess.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'control_response',
          response: { subtype: 'success', request_id: request.request_id, response: { models: [] } } }) + '\n')));
      });
      await expect(testExecutor.clearModel()).rejects.toThrow('retained');
      expect(freshProcess.stdin.end).not.toHaveBeenCalled();
      expect(testExecutor.getExecutionMetadata().model).toBe('opus');
      await testExecutor.destroy();
    }, 10000);

    it('listModels queries native Claude control initialize and caches the result', async () => {
      const testExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project');

      const freshProcess = new EventEmitter() as any;
      freshProcess.stdout = new EventEmitter();
      freshProcess.stderr = new EventEmitter();
      freshProcess.stdin = {
        write: vi.fn(),
        end: vi.fn(() => freshProcess.emit('close', 0, null)),
      };
      freshProcess.kill = vi.fn(() => freshProcess.emit('close', 0, null));
      freshProcess.pid = 77777;
      mockSpawn.mockReturnValue(freshProcess);

      const listPromise = testExecutor.listModels();
      await advanceStartup(freshProcess, false);

      const written = JSON.parse(freshProcess.stdin.write.mock.calls[0][0].trim());
      expect(written).toMatchObject({
        type: 'control_request',
        request: { subtype: 'initialize' },
      });
      expect(typeof written.request_id).toBe('string');

      freshProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: written.request_id,
          response: {
            models: [
              {
                value: 'claude-3-7-sonnet',
                displayName: 'Claude 3.7 Sonnet',
                supportsEffort: true,
                supportedEffortLevels: ['low', 'medium', 'high'],
              },
              {
                value: 'claude-3-5-haiku',
                displayName: 'Claude 3.5 Haiku',
                supportsEffort: false,
              },
            ],
          },
        },
      }) + '\n'));

      const models = await listPromise;
      expect(models).toHaveLength(2);
      expect(models[0].id).toBe('claude-3-7-sonnet');
      expect(models[0].supportedReasoningEfforts).toEqual(['low', 'medium', 'high']);
      expect(models[1].id).toBe('claude-3-5-haiku');
      expect(models[1].supportedReasoningEfforts).toBeUndefined();

      // Verify cached without another stdin write
      freshProcess.stdin.write.mockClear();
      const cachedModels = await testExecutor.listModels();
      expect(freshProcess.stdin.write).not.toHaveBeenCalled();
      expect(cachedModels).toEqual(models);

      await testExecutor.destroy();
    }, 10000);

    it('listEfforts and setEffort query native effort choices and validate changes', async () => {
      const testExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project');

      const freshProcess = new EventEmitter() as any;
      freshProcess.stdout = new EventEmitter();
      freshProcess.stderr = new EventEmitter();
      freshProcess.stdin = {
        write: vi.fn(),
        end: vi.fn(() => freshProcess.emit('close', 0, null)),
      };
      freshProcess.kill = vi.fn(() => freshProcess.emit('close', 0, null));
      freshProcess.pid = 88888;
      mockSpawn.mockReturnValue(freshProcess);

      const effortsPromise = testExecutor.listEfforts();
      await advanceStartup(freshProcess, false);

      const written = JSON.parse(freshProcess.stdin.write.mock.calls[0][0].trim());
      freshProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: written.request_id,
          response: {
            models: [
              {
                value: 'default',
                resolvedModel: 'claude-3-7-sonnet',
                displayName: 'Default',
                supportsEffort: true,
                supportedEffortLevels: ['low', 'medium', 'high'],
              },
            ],
          },
        },
      }) + '\n'));

      const efforts = await effortsPromise;
      expect(efforts.choices).toEqual([
        { value: 'low', displayName: 'low' },
        { value: 'medium', displayName: 'medium' },
        { value: 'high', displayName: 'high' },
      ]);
      expect(efforts.supportsReset).toBe(true);

      // setEffort invalid value rejects
      const invalidResult = await testExecutor.setEffort('unsupported');
      expect(invalidResult.success).toBe(false);
      expect(invalidResult.error).toContain('Unsupported reasoning effort');

      // setEffort valid value succeeds and stops process
      const validResult = await testExecutor.setEffort('high');
      expect(validResult.success).toBe(true);
      expect(validResult.output).toBe('Reasoning effort set to high.');
      expect(freshProcess.stdin.end).toHaveBeenCalled();

      // Next spawn includes --effort high
      const spawnProcess = new EventEmitter() as any;
      spawnProcess.stdout = new EventEmitter();
      spawnProcess.stderr = new EventEmitter();
      spawnProcess.stdin = {
        write: vi.fn(),
        end: vi.fn(() => spawnProcess.emit('close', 0, null)),
      };
      spawnProcess.kill = vi.fn(() => spawnProcess.emit('close', 0, null));
      spawnProcess.pid = 99999;
      mockSpawn.mockReturnValue(spawnProcess);

      const execPromise = testExecutor.execute('effort test');
      await advanceStartup(spawnProcess);

      expect(mockSpawn).toHaveBeenCalledWith(
        'claude',
        expect.arrayContaining(['--effort', 'high']),
        expect.any(Object)
      );

      spawnProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 's-effort',
        cwd: '/home/user/test-project',
      }) + '\n'));
      spawnProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'effort done',
        is_error: false,
      }) + '\n'));
      await execPromise;

      // setEffort auto clears effort
      const resetResult = await testExecutor.setEffort('auto');
      expect(resetResult.success).toBe(true);
      expect(resetResult.output).toBe('Reasoning effort restored to default.');

      await testExecutor.destroy();
    }, 10000);

    it('setModel rejects incompatible effort without silently changing a saved preference', async () => {
      const testExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project', undefined, 'claude-3-7-sonnet');

      const freshProcess = new EventEmitter() as any;
      freshProcess.stdout = new EventEmitter();
      freshProcess.stderr = new EventEmitter();
      freshProcess.stdin = {
        write: vi.fn(),
        end: vi.fn(() => freshProcess.emit('close', 0, null)),
      };
      freshProcess.kill = vi.fn(() => freshProcess.emit('close', 0, null));
      freshProcess.pid = 11111;
      mockSpawn.mockReturnValue(freshProcess);

      // Populate catalog
      const listPromise = testExecutor.listModels();
      await advanceStartup(freshProcess, false);
      const written = JSON.parse(freshProcess.stdin.write.mock.calls[0][0].trim());
      freshProcess.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: written.request_id,
          response: {
            models: [
              {
                value: 'claude-3-7-sonnet',
                displayName: 'Claude 3.7 Sonnet',
                supportsEffort: true,
                supportedEffortLevels: ['low', 'medium', 'high'],
              },
              {
                value: 'claude-3-5-haiku',
                displayName: 'Claude 3.5 Haiku',
                supportsEffort: false,
              },
            ],
          },
        },
      }) + '\n'));
      await listPromise;

      const effortSet = await testExecutor.setEffort('high');
      expect(effortSet.success).toBe(true);

      // Switch to haiku which does not support effort
      freshProcess.stdin.write.mockClear();
      // Cold selection must not start a host merely to validate saved effort.
      const setModelResult = await testExecutor.setModel('claude-3-5-haiku');
      expect(freshProcess.stdin.write).not.toHaveBeenCalled();
      expect(setModelResult.success).toBe(false);
      expect(setModelResult.error).toContain('Reset /effort auto');
      expect(testExecutor.getExecutionMetadata()).toMatchObject({ model: 'claude-3-7-sonnet', reasoningEffort: 'high' });

      await testExecutor.destroy();
    }, 10000);
  });

  describe('native control lifecycle', () => {
    function bind() {
      const child = Object.assign(new EventEmitter(), { killed: false,
        stdin: { write: vi.fn(), end: vi.fn() }, kill: vi.fn() });
      child.stdin.end.mockImplementation(() => child.emit('close', 0, null));
      (executor as any).claudeProcess = child;
      vi.spyOn(executor as any, 'startProcess').mockResolvedValue(undefined);
      const reply = (packet: any, response: object) => (executor as any).handleOutputLine(JSON.stringify({
        type: 'control_response', response: { subtype: 'success', request_id: packet.request_id, response } }));
      return { child, reply };
    }

    it('shares one initialization, ignores foreign responses, and keeps account data out of output and logs', async () => {
      const { child, reply } = bind();
      const first = executor.listModels();
      const second = executor.listModels();
      void first.catch(() => undefined);
      void second.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(child.stdin.write).toHaveBeenCalledTimes(1);
      const packet = JSON.parse(child.stdin.write.mock.calls[0][0]);
      reply({ request_id: 'foreign-request' }, { models: [{ value: 'wrong-model' }] });
      expect((executor as any).pendingControlRequests.size).toBe(1);
      reply(packet, { models: [{ value: 'model-a', supportsEffort: true, supportedEffortLevels: ['high'] }],
        account: { email: 'synthetic@example.com', token: 'synthetic-token' } });
      expect(await first).toEqual(await second);
      expect((executor as any).pendingControlRequests.size).toBe(0);
      expect((executor as any).currentOutputBuffer.join('')).not.toContain('synthetic-token');
      expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('synthetic-token');
      expect((executor as any).cachedRawEntries).toEqual([expect.objectContaining({ value: 'model-a' })]);
      await (executor as any).stopProcess();
      expect((executor as any).cachedModelCatalog).toBeNull();
      const replacement = bind();
      const next = executor.listModels();
      await vi.advanceTimersByTimeAsync(0);
      expect(replacement.child.stdin.write).toHaveBeenCalledTimes(1);
      const request = JSON.parse(replacement.child.stdin.write.mock.calls[0][0]);
      replacement.reply(request, { models: [{ value: 'replacement-model' }] });
      expect((await next)[0].id).toBe('replacement-model');
    });

    it('expires a silent control request and cancels another pending request on stop', async () => {
      vi.useFakeTimers();
      try {
        bind();
        const pending = executor.listModels();
        const failed = expect(pending).rejects.toThrow('timed out');
        await vi.advanceTimersByTimeAsync(10_001);
        await failed;
        expect((executor as any).pendingControlRequests.size).toBe(0);
        const next = executor.listModels();
        const cancelled = expect(next).rejects.toThrow('process stopped');
        await vi.advanceTimersByTimeAsync(0);
        await (executor as any).stopProcess();
        await cancelled;
      } finally { vi.useRealTimers(); }
    });

    it('bounds an unconfirmed process stop and retains the child instead of pretending it exited', async () => {
      vi.useFakeTimers();
      try {
        const { child } = bind();
        child.stdin.end.mockImplementation(() => {});
        const failed = expect((executor as any).stopProcess()).rejects.toThrow('exit could not be confirmed');
        await vi.advanceTimersByTimeAsync(9_001);
        await failed;
        expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
        expect((executor as any).claudeProcess).toBe(child);
        // The fixture has no OS process; simulate its eventual confirmed exit.
        (executor as any).claudeProcess = null;
        (executor as any).isStopping = false;
      } finally { vi.useRealTimers(); }
    });
  });

  describe('compactWhenFull()', () => {
    beforeEach(() => mockFs.readFileSync.mockReturnValue(JSON.stringify({ id: 'test-session' })));
    it('should return error when no active session exists', async () => {
      // When session file doesn't exist, sessionId will be null
      mockFs.existsSync.mockReturnValue(false);
      const noSessionExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project');

      const result = await noSessionExecutor.compactWhenFull();

      expect(result.success).toBe(false);
      expect(result.error).toContain('No active session');
      await noSessionExecutor.destroy();
    });

    it('should run external compact, reload session, and restart', async () => {
      mockFs.readFileSync.mockReturnValue(JSON.stringify({ id: 'test-session' }));
      // Constructor reads session from disk via loadSessionId() — mock returns 'test-session'
      // No persistent process is running (constructor doesn't spawn one)
      // So stopProcess() returns immediately

      const compactProcess = new EventEmitter() as any;
      compactProcess.stdout = new EventEmitter();
      compactProcess.stderr = new EventEmitter();
      compactProcess.stdin = { write: vi.fn(), end: vi.fn() };
      compactProcess.kill = vi.fn();
      compactProcess.pid = 22222;

      const restartProcess = new EventEmitter() as any;
      restartProcess.stdout = new EventEmitter();
      restartProcess.stderr = new EventEmitter();
      restartProcess.stdin = { write: vi.fn(), end: vi.fn() };
      restartProcess.kill = vi.fn();
      restartProcess.pid = 33333;

      mockSpawn
        .mockReturnValueOnce(compactProcess)   // external compact (first spawn)
        .mockReturnValueOnce(restartProcess);  // restart after compact (second spawn)

      const testExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project');
      (testExecutor as any).sessionId = 'test-session';
      // Use an explicit synthetic saved session for native compaction.

      const compactPromise = testExecutor.compactWhenFull();

      // Compact process emits output and exits successfully
      await readyExternalProcess(compactProcess);
      compactProcess.stdout.emit('data', Buffer.from('Compacted successfully.\n'));
      compactProcess.emit('exit', 0, null);
      compactProcess.emit('close', 0, null);

      // After compact, loadSessionId() re-reads from disk — return new session
      mockFs.readFileSync.mockReturnValue(JSON.stringify({ id: 'new-compacted-session' }));

      // Advance the restart liveness check before awaiting compaction.
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await compactPromise;

      expect(result.success).toBe(true);
      expect(result.output).toContain('Compacted');

      // Verify external compact spawned with --resume and --print
      expect(mockSpawn).toHaveBeenCalledTimes(2);
      const compactCall = mockSpawn.mock.calls[0];
      expect(compactCall[1]).toContain('--resume');
      expect(compactCall[1]).toContain('test-session');
      expect(compactCall[1]).not.toContain('--settings');
      expect(compactCall[1]).toContain('--print');
      expect(compactCall[1]).toContain('/compact');
      expect(compactCall[2]?.env?.CLAUDE_CODE_DISABLE_CRON).toBe('1');
      expect(compactCall[1]).not.toContain('--await-initialize');

      restartProcess.emit('exit', 0, null);
      restartProcess.emit('close', 0, null);
      await testExecutor.destroy();
    }, 10000);

    it('should restart process if external compact fails', async () => {
      // No persistent process running — stopProcess() returns immediately
      const failingCompactProcess = new EventEmitter() as any;
      failingCompactProcess.stdout = new EventEmitter();
      failingCompactProcess.stderr = new EventEmitter();
      failingCompactProcess.stdin = { write: vi.fn(), end: vi.fn() };
      failingCompactProcess.kill = vi.fn();
      failingCompactProcess.pid = 55555;

      const restartProcess = new EventEmitter() as any;
      restartProcess.stdout = new EventEmitter();
      restartProcess.stderr = new EventEmitter();
      restartProcess.stdin = { write: vi.fn(), end: vi.fn() };
      restartProcess.kill = vi.fn();
      restartProcess.pid = 66666;

      mockSpawn
        .mockReturnValueOnce(failingCompactProcess)
        .mockReturnValueOnce(restartProcess);

      const testExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project');

      const compactPromise = testExecutor.compactWhenFull();

      // Compact process fails (non-zero exit)
      await readyExternalProcess(failingCompactProcess);
      failingCompactProcess.emit('exit', 1, null);
      failingCompactProcess.emit('close', 1, null);

      await vi.advanceTimersByTimeAsync(1_000);
      const result = await compactPromise;

      expect(result.success).toBe(false);
      expect(result.error).toContain('code 1');

      // Verify process was restarted despite compact failure
      expect(mockSpawn).toHaveBeenCalledTimes(2);

      restartProcess.emit('exit', 0, null);
      restartProcess.emit('close', 0, null);
      await testExecutor.destroy();
    }, 10000);

    it('should stream compact output to onStream callback', async () => {
      // No persistent process running — stopProcess() returns immediately
      const compactProcess = new EventEmitter() as any;
      compactProcess.stdout = new EventEmitter();
      compactProcess.stderr = new EventEmitter();
      compactProcess.stdin = { write: vi.fn(), end: vi.fn() };
      compactProcess.kill = vi.fn();
      compactProcess.pid = 88888;

      const restartProcess = new EventEmitter() as any;
      restartProcess.stdout = new EventEmitter();
      restartProcess.stderr = new EventEmitter();
      restartProcess.stdin = { write: vi.fn(), end: vi.fn() };
      restartProcess.kill = vi.fn();
      restartProcess.pid = 99999;

      mockSpawn
        .mockReturnValueOnce(compactProcess)
        .mockReturnValueOnce(restartProcess);

      const testExecutor = new ClaudePersistentExecutor(directoryGuard, '~/test-project');

      const chunks: string[] = [];
      const compactPromise = testExecutor.compactWhenFull((chunk) => chunks.push(chunk));

      await readyExternalProcess(compactProcess);
      compactProcess.stdout.emit('data', Buffer.from('Summarizing...'));
      compactProcess.stdout.emit('data', Buffer.from('Done.'));
      compactProcess.emit('exit', 0, null);
      compactProcess.emit('close', 0, null);

      await vi.advanceTimersByTimeAsync(1_000);
      await compactPromise;

      expect(chunks).toContain('Summarizing...');
      expect(chunks).toContain('Done.');

      restartProcess.emit('exit', 0, null);
      restartProcess.emit('close', 0, null);
      await testExecutor.destroy();
    }, 10000);
  });
});

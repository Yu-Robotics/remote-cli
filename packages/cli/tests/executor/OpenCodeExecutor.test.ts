import { imageSamples } from '../fixtures/imageSamples';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { OpenCodeExecutor } from '../../src/executor/OpenCodeExecutor';
import type { AcpEventCallbacks, AcpTransport } from '../../src/executor/acp/AcpClient';
import type { AcpConfigOption, AcpContentBlock, AcpSessionResult } from '../../src/executor/acp/AcpTypes';

const originalHome = process.env.HOME;

const options: AcpConfigOption[] = [
  {
    id: 'model', name: 'Model', type: 'select', currentValue: 'opencode/free-a',
    options: [{ value: 'opencode/free-a', name: 'Free A' }, { value: 'opencode/free-b', name: 'Free B' }],
  },
  {
    id: 'effort', name: 'Effort', type: 'select', currentValue: 'default',
    options: ['minimal', 'low', 'medium', 'high', 'default'].map((value) => ({ value, name: value })),
  },
];

class FakeTransport implements AcpTransport {
  initialize = vi.fn().mockResolvedValue({ protocolVersion: 1 });
  newSession = vi.fn(async (): Promise<AcpSessionResult> => ({ sessionId: 'ses-new', configOptions: options }));
  loadSession = vi.fn(async (): Promise<AcpSessionResult> => ({ configOptions: options }));
  setConfigOption = vi.fn(async (_sessionId: string, id: string, value: string): Promise<AcpSessionResult> => ({
    configOptions: options.map((option) => option.id === id ? { ...option, currentValue: value } : option),
  }));
  deleteSession = vi.fn().mockResolvedValue(undefined);
  sendCancel = vi.fn();
  destroy = vi.fn();
  prompt = vi.fn(async (_sessionId: string, _blocks: AcpContentBlock[]) => ({ stopReason: 'end_turn' }));
}

describe('OpenCodeExecutor', () => {
  let home: string;
  let project: string;
  let transport: FakeTransport;
  let callbacks: AcpEventCallbacks;
  let executor: OpenCodeExecutor;

  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(process.cwd(), '.opencode-executor-test-')));
    project = path.join(home, 'project');
    await fs.mkdir(project);
    process.env.HOME = home;
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.spyOn(os, 'tmpdir').mockReturnValue(home);
    transport = new FakeTransport();
    callbacks = {};
    executor = new OpenCodeExecutor(new DirectoryGuard([home]), {
      initialWorkingDirectory: project,
      threadId: 'thread-a',
      sessionBaseDir: path.join(home, '.remote-cli', 'opencode-sessions'),
      clientFactory: (next) => {
        callbacks = next;
        return transport;
      },
    });
  });

  afterEach(async () => {
    await executor.destroy();
    vi.restoreAllMocks();
    await fs.rm(home, { recursive: true, force: true });
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  });

  it('creates a session, streams text, and persists the session pointer', async () => {
    transport.prompt.mockImplementationOnce(async () => {
      callbacks.onTextChunk?.({ type: 'text', text: 'hello' });
      return { stopReason: 'end_turn' };
    });
    const chunks: string[] = [];
    const result = await executor.execute('hi', { onStream: (chunk) => chunks.push(chunk) });

    expect(result).toMatchObject({ success: true, output: 'hello', sessionAbbr: 'ses-new' });
    expect(chunks).toEqual(['hello']);
    expect(transport.newSession).toHaveBeenCalledWith(project);
    const stored = JSON.parse(await fs.readFile(path.join(home, '.remote-cli', 'opencode-sessions', 'thread-a.json'), 'utf8'));
    expect(stored.id).toBe('ses-new');
  });

  it('releases only a known synthetic metadata session before its transport is destroyed', async () => {
    const preview = new OpenCodeExecutor(new DirectoryGuard([home]), { initialWorkingDirectory: project,
      threadId: 'settings-meta-fixture', delegationWorker: true,
      sessionBaseDir: path.join(home, '.remote-cli', 'opencode-sessions'), clientFactory: () => transport });
    try {
      preview.prepareMetadataCleanup('settings-meta-fixture');
      await preview.listModels();
      await preview.releaseMetadataSession();
      expect(transport.deleteSession).toHaveBeenCalledWith('ses-new');
      expect(transport.destroy).not.toHaveBeenCalled();
      await executor.releaseMetadataSession();
      expect(transport.deleteSession).toHaveBeenCalledTimes(1);
    } finally { await preview.destroy(); }
  });

  it('keeps ACP thought chunks out of all visible text and final output', async () => {
    transport.prompt.mockImplementationOnce(async () => {
      callbacks.onThoughtChunk?.({ type: 'text', text: 'Private thought' });
      callbacks.onTextChunk?.({ type: 'text', text: 'Public answer' });
      return { stopReason: 'end_turn' };
    });
    const stream = vi.fn();
    const display = vi.fn();

    const result = await executor.execute('hi', { onStream: stream, onDisplayText: display });

    expect(stream.mock.calls.map(([text]) => text)).toEqual(['Public answer']);
    expect(display.mock.calls.map(([text]) => text)).toEqual(['Public answer']);
    expect(result.output).toBe('Public answer');
  });

  it('reports a deleted working directory before creating an ACP session', async () => {
    await fs.rm(project, { recursive: true, force: true });

    const result = await executor.execute('inspect');

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Working directory no longer exists') });
    expect(transport.initialize).not.toHaveBeenCalled();
  });

  it('keeps the directory error when the path itself contains "not found"', async () => {
    // A parent directory named e.g. "bug_not_found" makes the friendly
    // working-directory message contain "not found"; the CLI-not-installed
    // mapping must not claim that text as a missing executable.
    const tricky = path.join(home, 'bug_not_found');
    const missing = path.join(tricky, 'project');
    await fs.mkdir(tricky);

    const trickyExecutor = new OpenCodeExecutor(new DirectoryGuard([home]), {
      initialWorkingDirectory: missing,
      threadId: 'thread-tricky',
      sessionBaseDir: path.join(home, '.remote-cli', 'opencode-sessions'),
      clientFactory: () => transport,
    });
    try {
      const result = await trickyExecutor.execute('inspect');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Working directory no longer exists');
      expect(result.error).not.toContain('is not installed');
    } finally {
      await trickyExecutor.destroy();
    }
  });

  it('loads a persisted session after executor recreation', async () => {
    await fs.mkdir(path.join(home, '.remote-cli', 'opencode-sessions'), { recursive: true });
    await fs.writeFile(
      path.join(home, '.remote-cli', 'opencode-sessions', 'thread-b.json'),
      JSON.stringify({ id: 'ses-existing', cwd: project })
    );
    const restored = new OpenCodeExecutor(new DirectoryGuard([home]), {
      initialWorkingDirectory: project,
      threadId: 'thread-b',
      sessionBaseDir: path.join(home, '.remote-cli', 'opencode-sessions'),
      clientFactory: () => transport,
    });
    await restored.execute('continue', {});
    expect(transport.loadSession).toHaveBeenCalledWith('ses-existing', project);
    expect(transport.newSession).not.toHaveBeenCalled();
    await restored.destroy();
  });

  it('does not reuse a retired cached client after configured initialization fails', async () => {
    const replacement = new FakeTransport();
    transport.setConfigOption.mockRejectedValueOnce(new Error('Synthetic configuration failure'));
    await executor.destroy();
    const factory = vi.fn().mockReturnValueOnce(transport).mockReturnValue(replacement);
    executor = new OpenCodeExecutor(new DirectoryGuard([home]), { model: 'opencode/free-b',
      initialWorkingDirectory: project, sessionBaseDir: path.join(home, 'retry-sessions'), clientFactory: factory });
    await expect(executor.listModels()).rejects.toThrow('Synthetic configuration failure');
    expect(executor.isProcessRunning()).toBe(false);
    await expect(executor.listModels()).resolves.toHaveLength(2);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(replacement.loadSession).toHaveBeenCalledWith('ses-new', project);
    expect(replacement.newSession).not.toHaveBeenCalled();
    expect(transport.prompt).not.toHaveBeenCalled();
  });

  it('passes image attachments as native ACP content blocks', async () => {
    await executor.execute('inspect', {
      attachments: [{ type: 'image', data: imageSamples['image/png'], mimeType: 'image/png' }],
    });
    expect(transport.prompt).toHaveBeenCalledWith('ses-new', [
      { type: 'text', text: 'inspect' },
      { type: 'image', data: imageSamples['image/png'], mimeType: 'image/png' },
    ]);
  });

  it('maps ACP tool calls and results to executor callbacks', async () => {
    const onToolUse = vi.fn();
    const onToolResult = vi.fn();
    transport.prompt.mockImplementationOnce(async () => {
      callbacks.onToolCall?.({ toolCallId: 'tool-1', title: 'Run command', kind: 'execute', rawInput: { command: 'pwd' } });
      callbacks.onToolResult?.({ toolCallId: 'tool-1', status: 'completed', content: [{ type: 'text', text: '/tmp' }] });
      return { stopReason: 'end_turn' };
    });
    await executor.execute('pwd', { onToolUse, onToolResult });
    expect(onToolUse).toHaveBeenCalledWith({ id: 'tool-1', name: 'Bash', title: 'Run command', input: { command: 'pwd' } });
    expect(onToolResult).toHaveBeenCalledWith({ tool_use_id: 'tool-1', content: '/tmp', is_error: false });
  });

  it('preserves ACP file diffs in tool results', async () => {
    const onToolResult = vi.fn();
    transport.prompt.mockImplementationOnce(async () => {
      callbacks.onToolResult?.({
        toolCallId: 'tool-edit',
        status: 'completed',
        content: [{ type: 'diff', path: 'src/app.ts', oldText: 'const a = 1;', newText: 'const a = 2;' }],
      });
      return { stopReason: 'end_turn' };
    });
    await executor.execute('edit', { onToolResult });
    expect(onToolResult).toHaveBeenCalledWith(expect.objectContaining({
      tool_use_id: 'tool-edit',
      diff: expect.stringContaining('+++ b/src/app.ts'),
    }));
  });

  it('lists models from ACP session config options', async () => {
    const models = await executor.listModels();
    expect(models.map((model) => model.id)).toEqual(['opencode/free-a', 'opencode/free-b']);
    expect(models[0]).toMatchObject({ isCurrent: true, isDefault: undefined, inputModalities: ['text', 'image'] });
    expect(models[1]).toMatchObject({ isCurrent: false, isDefault: undefined });
  });

  it('lists efforts with choices, current, and reset support', async () => {
    const efforts = await executor.listEfforts();
    expect(efforts.supportsReset).toBe(true);
    expect(efforts.choices.map((c) => c.value)).toEqual(['minimal', 'low', 'medium', 'high', 'default']);
    expect(efforts.current).toBeUndefined(); // currentValue is 'default' which is effortAutoValue

    await executor.setEffort('high');
    const updatedEfforts = await executor.listEfforts();
    expect(updatedEfforts.current).toBe('high');
  });

  it('prefers reported config values over saved requests when native settings differ', async () => {
    await executor.setModel('opencode/free-b');
    await executor.setEffort('high');
    (executor as any).updateConfigOptions({ configOptions: options.map(option =>
      option.id === 'effort' ? { ...option, currentValue: 'low' } : option) });
    expect(executor.getExecutionMetadata()).toMatchObject({ model: 'opencode/free-a', modelSource: 'reported',
      reasoningEffort: 'low', effortSource: 'reported' });
    const listed = await executor.listModels();
    expect(listed.find(model => model.id === 'opencode/free-a')?.isCurrent).toBe(true);
    expect(listed.find(model => model.id === 'opencode/free-b')?.isCurrent).toBe(false);
    expect((await executor.listEfforts()).current).toBe('low');
  });

  it('supports grouped select options in model and effort catalogs', async () => {
    const groupedTransport = new FakeTransport();
    groupedTransport.newSession.mockResolvedValueOnce({
      sessionId: 'ses-grouped',
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          currentValue: 'grouped-model-1',
          options: [
            {
              group: 'Provider A',
              options: [
                { value: 'grouped-model-1', name: 'Model 1' },
                { value: 'grouped-model-2', name: 'Model 2' },
              ],
            },
          ] as any,
        },
        {
          id: 'effort',
          name: 'Effort',
          type: 'select',
          currentValue: 'high',
          options: [
            {
              group: 'Efforts',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
              ],
            },
          ] as any,
        },
      ],
    });

    const groupedExecutor = new OpenCodeExecutor(new DirectoryGuard([project]), {
      initialWorkingDirectory: project,
      sessionBaseDir: path.join(home, 'opencode-sessions'),
      threadId: 'thread-grouped',
      clientFactory: () => groupedTransport,
    });

    const groupedModels = await groupedExecutor.listModels();
    expect(groupedModels).toHaveLength(2);
    expect(groupedModels[0]).toMatchObject({ id: 'grouped-model-1', displayName: 'Model 1', isCurrent: true });
    expect(groupedModels[1]).toMatchObject({ id: 'grouped-model-2', displayName: 'Model 2', isCurrent: false });

    const groupedEfforts = await groupedExecutor.listEfforts();
    expect(groupedEfforts.choices).toEqual([
      { value: 'low', displayName: 'Low' },
      { value: 'high', displayName: 'High' },
    ]);
    expect(groupedEfforts.current).toBe('high');
  });

  it('sets a known model and rejects an unknown model', async () => {
    await executor.listModels();
    await expect(executor.setModel('opencode/free-b')).resolves.toMatchObject({ success: true });
    expect(transport.setConfigOption).toHaveBeenCalledWith('ses-new', 'model', 'opencode/free-b');
    await expect(executor.setModel('missing/model')).resolves.toMatchObject({ success: false });
  });

  it('maps auto effort to the ACP default option', async () => {
    await executor.listModels();
    await expect(executor.setEffort('auto')).resolves.toMatchObject({ success: true });
    expect(transport.setConfigOption).toHaveBeenCalledWith('ses-new', 'effort', 'default');
  });

  it('sends cooperative cancellation for an active prompt', async () => {
    let finish!: (value: { stopReason: string }) => void;
    transport.prompt.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const running = executor.execute('wait', {});
    await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalled());
    await expect(executor.abort()).resolves.toBe(true);
    expect(transport.sendCancel).toHaveBeenCalledWith('ses-new');
    finish({ stopReason: 'cancelled' });
    await expect(running).resolves.toMatchObject({ success: false });
  });

  it('starts a fresh session after changing working directory', async () => {
    const other = path.join(home, 'other');
    await fs.mkdir(other);
    await executor.execute('first', {});
    await executor.setWorkingDirectory(other);
    transport.newSession.mockResolvedValueOnce({ sessionId: 'ses-other', configOptions: options });
    await executor.execute('second', {});
    expect(transport.destroy).toHaveBeenCalled();
    expect(executor.getSessionId()).toBe('ses-other');
  });

  it('recreates the ACP transport after a prompt failure', async () => {
    const replacement = new FakeTransport();
    transport.prompt.mockRejectedValueOnce(new Error('ACP process exited'));
    let created = 0;
    const recovering = new OpenCodeExecutor(new DirectoryGuard([home]), {
      initialWorkingDirectory: project,
      threadId: 'thread-recovery',
      sessionBaseDir: path.join(home, '.remote-cli', 'opencode-sessions'),
      clientFactory: (next) => {
        callbacks = next;
        return created++ === 0 ? transport : replacement;
      },
    });

    await expect(recovering.execute('first', {})).resolves.toMatchObject({ success: false });
    await expect(recovering.execute('second', {})).resolves.toMatchObject({ success: true });
    expect(transport.destroy).toHaveBeenCalled();
    expect(replacement.loadSession).toHaveBeenCalledWith('ses-new', project);
    await recovering.destroy();
  });

  it('keeps configured ACP tool auto-approval on the first allow option', async () => {
    let selected = -1;
    transport.prompt.mockImplementationOnce(async () => {
      selected = await callbacks.onPermissionRequest!('Run tests', [
        { kind: 'allow_once', optionId: 'yes' },
        { kind: 'reject_once', optionId: 'no' },
      ]);
      return { stopReason: 'end_turn' };
    });

    await expect(executor.execute('test', {})).resolves.toMatchObject({ success: true });
    expect(selected).toBe(0);
  });

  it('relays ACP permission requests through executor input when auto-approve is disabled', async () => {
    const interactive = new OpenCodeExecutor(new DirectoryGuard([home]), {
      initialWorkingDirectory: project,
      threadId: 'thread-permission',
      autoApprove: false,
      sessionBaseDir: path.join(home, '.remote-cli', 'opencode-sessions'),
      clientFactory: (next) => {
        callbacks = next;
        return transport;
      },
    });
    let selected = -1;
    transport.prompt.mockImplementationOnce(async () => {
      selected = await callbacks.onPermissionRequest!('Run tests', [
        { kind: 'allow_once', optionId: 'yes' },
        { kind: 'reject_once', optionId: 'no' },
      ]);
      return { stopReason: 'end_turn' };
    });

    const running = interactive.execute('test', {});
    await vi.waitFor(() => expect(interactive.isWaitingInput()).toBe(true));
    expect(interactive.sendInput('yes')).toBe(true);
    await expect(running).resolves.toMatchObject({ success: true });
    expect(selected).toBe(0);
    await interactive.destroy();
  });

  it('relays ACP ask-user choices even when tool auto-approval is enabled', async () => {
    let selected = -1;
    transport.prompt.mockImplementationOnce(async () => {
      selected = await callbacks.onPermissionRequest!('Choose a strategy', [
        { kind: 'allow_once', optionId: 'q0_opt_0', name: 'Fast' },
        { kind: 'allow_once', optionId: 'q0_opt_1', name: 'Safe' },
        { kind: 'reject_once', optionId: 'q0_skip', name: 'Skip' },
      ]);
      return { stopReason: 'end_turn' };
    });

    const running = executor.execute('choose', {});
    await vi.waitFor(() => expect(executor.isWaitingInput()).toBe(true));
    expect(executor.sendInput('2')).toBe(true);
    await expect(running).resolves.toMatchObject({ success: true });
    expect(selected).toBe(1);
  });
});

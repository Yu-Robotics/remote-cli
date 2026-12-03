import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ClaudePersistentExecutor } from '../src/executor/ClaudePersistentExecutor';
import { DirectoryGuard } from '../src/security/DirectoryGuard';
import type { ClaudeSandboxConfig } from '../src/types/config';
import { createExecutor } from '../src/executor';
import { claudeCodeHooks } from '../src/hooks/ClaudeCodeHooks';

vi.mock('child_process', () => ({ spawn: vi.fn() }));

describe('Claude sandbox launch policy', () => {
  let home: string;
  let executor: ClaudePersistentExecutor | undefined;
  let child: any;
  let nativeSettings: unknown;

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-launch-test-')));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.spyOn(os, 'platform').mockReturnValue('linux');
    vi.stubEnv('PATH', home);
    vi.useFakeTimers();
    child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { writable: true, write: vi.fn(), end: vi.fn(() => child.emit('close', 0, null)) };
    child.kill = vi.fn();
    nativeSettings = { effective: { env: {} }, sources: [] };
    child.stdin.write.mockImplementation((line: string) => {
      const message = JSON.parse(line);
      if (message.type !== 'control_request') return;
      queueMicrotask(() => child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'control_response', response: {
        subtype: 'success', request_id: message.request_id, response: message.request.subtype === 'get_settings' ? nativeSettings : { models: [] },
      } }) + '\n')));
    });
    vi.mocked(spawn).mockReturnValue(child);
  });

  afterEach(async () => {
    child.emit('close', 0, null);
    await executor?.destroy();
    executor = undefined;
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  function create(config?: ClaudeSandboxConfig): ClaudePersistentExecutor {
    executor = new ClaudePersistentExecutor(new DirectoryGuard([home]), home, 'test', undefined, config);
    // The real MCP socket protocol has its own tests; this test checks the CLI contract.
    vi.spyOn(executor as any, 'ensureApprovalServer').mockResolvedValue('/tmp/test-approval.sock');
    return executor;
  }

  it('registers scheduling tools without worker powers or sandbox escalation and reuses identical configuration', async () => {
    for (const tool of ['bwrap', 'socat']) fs.writeFileSync(path.join(home, tool), '', { mode: 0o700 });
    const active = create({ mode: 'read-only' });
    const registration = { url: 'http://127.0.0.1:12345/', token: 'fixture-token', groups: ['scheduling'] as const };
    await active.configureManagedTools(registration);
    const stop = vi.spyOn(active as any, 'stopProcess');
    await active.configureManagedTools({ ...registration }); expect(stop).not.toHaveBeenCalled();
    const pending = active.execute('Synthetic ordinary request'); await vi.advanceTimersByTimeAsync(1000);
    const args = vi.mocked(spawn).mock.calls[0][1] as string[];
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    expect(settings.permissions.allow).toContain('mcp__remote-cli-delegation__remote_cli_schedule_create');
    expect(settings.permissions.allow).toContain('mcp__remote-cli-delegation__remote_cli_schedule_get');
    expect(settings.permissions.allow.some((name: string) => name.endsWith('__remote_cli_delegate'))).toBe(false);
    expect(settings.permissions.ask).toContain('Write'); expect(args).not.toContain('--dangerously-skip-permissions');
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'synthetic-session' }) + '\n'));
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', subtype: 'success' }) + '\n')); await pending;
    const change = active.configureManagedTools({ ...registration, groups: ['scheduling', 'delegation'] });
    child.emit('close', 0, null); await change;
    const resumed = active.execute('Synthetic second request'); await vi.advanceTimersByTimeAsync(1000);
    const next = vi.mocked(spawn).mock.calls[1][1] as string[];
    expect(next[next.indexOf('--resume') + 1]).toBe('synthetic-session');
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', subtype: 'success' }) + '\n')); await resumed;
  });

  it.each([false, true])('disables Cron on a fresh non-scheduling host (bridge: %s)', async withBridge => {
    vi.stubEnv('CLAUDE_CODE_DISABLE_CRON', '');
    const active = create();
    if (withBridge) await active.configureManagedTools({ url: 'http://127.0.0.1:12345/', token: 'fixture-token', groups: ['delegation'] });
    const result = active.execute('Synthetic ordinary request');
    await vi.advanceTimersByTimeAsync(1000);
    const call = vi.mocked(spawn).mock.calls[0];
    expect(call[2]?.env?.CLAUDE_CODE_DISABLE_CRON).toBe('1');
    expect(call[1]).not.toContain('--await-initialize');
    expect(process.env.CLAUDE_CODE_DISABLE_CRON).toBe('');
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', subtype: 'success' }) + '\n'));
    await expect(result).resolves.toMatchObject({ success: true });
  });

  it.each([false, true])('holds scheduling startup for initialize (resumed: %s)', async resumed => {
    const active = create();
    if (resumed) (active as any).sessionId = 'synthetic-restored-session';
    await active.configureManagedTools({ url: 'http://127.0.0.1:12345/', token: 'fixture-token', groups: ['scheduling'] });
    vi.stubEnv('CLAUDE_CODE_DISABLE_CRON', '');
    const pending = active.execute('Synthetic ordinary request');
    await vi.advanceTimersByTimeAsync(0);
    const call = vi.mocked(spawn).mock.calls[0];
    expect(call[1]).toContain('--await-initialize');
    expect(call[2]?.env?.CLAUDE_CODE_DISABLE_CRON).toBe('');
    expect(child.stdin.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    const frames = child.stdin.write.mock.calls.map(([line]: [string]) => JSON.parse(line));
    expect(frames[0].request.subtype).toBe('initialize');
    expect(frames[0].request.hooks.UserPromptSubmit).toHaveLength(1);
    expect(frames.findIndex((frame: any) => frame.type === 'user')).toBeGreaterThan(0);
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', subtype: 'success' }) + '\n'));
    await expect(pending).resolves.toMatchObject({ success: true });
  });

  it('blocks a restored wake while the initialize acknowledgement is still pending', async () => {
    const active = create();
    (active as any).sessionId = 'synthetic-restored-session';
    await active.configureManagedTools({ url: 'http://127.0.0.1:12345/', token: 'fixture-token', groups: ['scheduling'] });
    child.stdin.write.mockImplementation(() => true);
    const result = active.execute('Synthetic ordinary request');
    await vi.advanceTimersByTimeAsync(1000);
    const initialize = JSON.parse(child.stdin.write.mock.calls[0][0]);
    expect(initialize.request.subtype).toBe('initialize');
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'command_lifecycle', state: 'started',
      wakeup_source: 'schedule_wakeup', command_uuid: 'synthetic-startup-wake' }) + '\n'));
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'control_request', request_id: 'synthetic-startup-hook',
      request: { subtype: 'hook_callback', callback_id: 'remote-cli-session-schedules',
        input: { hook_event_name: 'UserPromptSubmit', prompt: 'Synthetic unowned reminder' } } }) + '\n'));
    const frames = child.stdin.write.mock.calls.map(([line]: [string]) => JSON.parse(line));
    expect(frames.at(-1).response.response.decision).toBe('block');
    expect(frames.some((frame: any) => frame.type === 'user')).toBe(false);
    child.emit('close', 0, null);
    await expect(result).resolves.toMatchObject({ success: false });
  });

  it('fails without dropping the bootstrap flag when native startup rejects it', async () => {
    const active = create();
    await active.configureManagedTools({ url: 'http://127.0.0.1:12345/', token: 'fixture-token', groups: ['scheduling'] });
    const result = active.execute('Synthetic ordinary request');
    await vi.advanceTimersByTimeAsync(0);
    child.stderr.emit('data', Buffer.from("error: unknown option '--await-initialize'"));
    child.emit('exit', 1, null);
    child.emit('close', 1, null);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toMatchObject({ success: false });
    // Settle the already-scheduled restart's liveness wait before fixture teardown.
    await vi.advanceTimersByTimeAsync(1000);
    expect(child.stdin.write).not.toHaveBeenCalled();
    for (const call of vi.mocked(spawn).mock.calls) expect(call[1]).toContain('--await-initialize');
  });

  it('preserves an explicit inherited Cron disable on a scheduling host', async () => {
    vi.stubEnv('CLAUDE_CODE_DISABLE_CRON', '1');
    const active = create();
    await active.configureManagedTools({ url: 'http://127.0.0.1:12345/', token: 'fixture-token', groups: ['scheduling'] });
    const startup = (active as any).startProcess();
    await vi.advanceTimersByTimeAsync(1000);
    await startup;
    expect(vi.mocked(spawn).mock.calls[0][2]?.env?.CLAUDE_CODE_DISABLE_CRON).toBe('1');
  });

  it('keeps ordinary chat on the original session after refusing cleanup on an explicitly Cron-disabled resume', async () => {
    vi.stubEnv('CLAUDE_CODE_DISABLE_CRON', '1');
    const active = create();
    const session = 'synthetic-history';
    (active as any).sessionId = session;
    const ownership = (active as any).scheduleHostOwnership();
    ownership.dependencies.identity = () => ({ host: 'fixture', boot: 'same-boot', namespace: 'fixture' });
    ownership.dependencies.processes = () => [{ pid: 2020, birth: 'original', command: 'fixture-claude' }];
    ownership.dependencies.gate = () => ({ verify() {}, close() {} });
    ownership.reserveForNewJob(2020, 'fixture-claude');
    ownership.close();
    const original = fs.readFileSync(ownership.filename);
    await active.configureManagedTools({ url: 'http://127.0.0.1:12345/', token: 'fixture-token', groups: ['scheduling'] });
    const first = active.execute('Synthetic foreground request');
    await vi.advanceTimersByTimeAsync(1000);
    const launch = vi.mocked(spawn).mock.calls[0];
    expect(launch[2]?.env?.CLAUDE_CODE_DISABLE_CRON).toBe('1');
    expect(launch[1]?.[launch[1].indexOf('--resume') + 1]).toBe(session);
    const emit = (frame: object) => child.stdout.emit('data', Buffer.from(JSON.stringify(frame) + '\n'));
    emit({ type: 'system', subtype: 'init', session_id: session, tools: ['CronCreate', 'CronDelete', 'CronList'],
      capabilities: ['msg_lifecycle_v1', 'lifecycle_wakeup_source_v1'] });
    emit({ type: 'result', subtype: 'success' });
    await expect(first).resolves.toMatchObject({ success: true });
    await expect(active.withReviewedNativeCleanup('review', () => true, host => host.inventory())).rejects.toThrow('cannot unlock native cleanup');
    expect(active).not.toHaveProperty('createNativeSchedule');
    expect(active.nativeScheduleAction('new')).toBeUndefined();
    const chat = active.execute('Synthetic follow-up');
    await vi.advanceTimersByTimeAsync(1000);
    emit({ type: 'result', subtype: 'success' });
    await expect(chat).resolves.toMatchObject({ success: true });
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(ownership.filename)).toEqual(original);
    const turns = child.stdin.write.mock.calls.map(([line]: [string]) => JSON.parse(line)).filter((frame: any) => frame.type === 'user');
    expect(turns.map((frame: any) => frame.message.content)).toEqual(['Synthetic foreground request', 'Synthetic follow-up']);
  });

  it.each([false, true])('disables Cron for delegated workers (resumed: %s)', async resumed => {
    vi.stubEnv('CLAUDE_CODE_DISABLE_CRON', '');
    executor = createExecutor(new DirectoryGuard([home]), { type: 'claude-persistent' }, home,
      'delegate-test', undefined, undefined, { lifecycleHooks: false }) as ClaudePersistentExecutor;
    if (resumed) (executor as any).sessionId = 'synthetic-worker-session';
    const startup = (executor as any).startProcess();
    await vi.advanceTimersByTimeAsync(1000);
    await startup;
    const call = vi.mocked(spawn).mock.calls[0];
    expect(call[2]?.env?.CLAUDE_CODE_DISABLE_CRON).toBe('1');
    expect(call[1]).not.toContain('--await-initialize');
    expect(process.env.CLAUDE_CODE_DISABLE_CRON).toBe('');
  });

  it('guards restored native schedules before ordinary chat without a managed bridge', async () => {
    const active = create();
    (active as any).sessionId = 'restored-session';
    const onStream = vi.fn();
    let finished = false;
    const result = active.execute('Continue ordinary chat', { onStream }).then(value => { finished = true; return value; });
    await vi.advanceTimersByTimeAsync(1000);
    const args = vi.mocked(spawn).mock.calls[0][1] as string[];
    expect(vi.mocked(spawn).mock.calls[0][2]?.env?.CLAUDE_CODE_DISABLE_CRON).toBe('1');
    expect(args).not.toContain('--await-initialize');
    const frames = child.stdin.write.mock.calls.map(([line]: [string]) => JSON.parse(line));
    const initialization = frames.findIndex((frame: any) => frame.request?.subtype === 'initialize');
    const foreground = frames.findIndex((frame: any) => frame.type === 'user');
    expect(initialization).toBeGreaterThanOrEqual(0);
    expect(foreground).toBeGreaterThan(initialization);
    expect(frames[initialization].request.hooks.UserPromptSubmit).toHaveLength(1);
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'command_lifecycle', state: 'started',
      wakeup_source: 'schedule_wakeup', command_uuid: 'fixture-orphan' }) + '\n'));
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'control_request', request_id: 'fixture-wake-hook',
      request: { subtype: 'hook_callback', callback_id: 'remote-cli-session-schedules',
        input: { hook_event_name: 'UserPromptSubmit', prompt: 'Synthetic restored reminder' } } }) + '\n'));
    expect(JSON.parse(child.stdin.write.mock.calls.at(-1)[0]).response.response.decision).toBe('block');
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'assistant', message: { content: [
      { type: 'text', text: 'Synthetic stale schedule output' },
    ] } }) + '\n'));
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', is_error: false,
      terminal_reason: 'completed', result: 'Synthetic blocked terminal' }) + '\n'));
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'command_lifecycle', state: 'completed',
      command_uuid: 'fixture-orphan' }) + '\n'));
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).toBe(false);
    expect(onStream).not.toHaveBeenCalled();
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', subtype: 'success' }) + '\n'));
    await expect(result).resolves.toMatchObject({ success: true });
  });

  it('keeps restored native schedules disabled in a restricted resumed process', async () => {
    for (const tool of ['bwrap', 'socat']) fs.writeFileSync(path.join(home, tool), '', { mode: 0o700 });
    const active = create({ mode: 'read-only' });
    (active as any).sessionId = 'restored-restricted-session';
    const result = active.execute('Continue ordinary chat');
    await vi.advanceTimersByTimeAsync(1000);
    const args = vi.mocked(spawn).mock.calls[0][1] as string[];
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    expect(settings).not.toHaveProperty('scheduledTasksEnabled');
    expect(vi.mocked(spawn).mock.calls[0][2]?.env?.CLAUDE_CODE_DISABLE_CRON).toBe('1');
    expect(args).not.toContain('--await-initialize');
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', subtype: 'success' }) + '\n'));
    await expect(result).resolves.toMatchObject({ success: true });
  });

  it.each(['disableAllHooks', 'allowManagedHooksOnly'])('refuses resumed chat when %s prevents the ownership guard', async policy => {
    const active = create();
    (active as any).sessionId = 'synthetic-restored-session';
    nativeSettings = { effective: { env: {}, [policy]: true }, sources: [] };
    const result = active.execute('Synthetic request must not reach the model');
    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toMatchObject({ success: false, error: 'Native managed-tool initialization failed.' });
    expect(child.stdin.write.mock.calls.map(([line]: [string]) => JSON.parse(line)).some((frame: any) => frame.type === 'user')).toBe(false);
    expect(child.stdin.end).toHaveBeenCalledOnce();
  });

  it('composes delegation with sandbox approvals and redacts credentials in launch logs', async () => {
    for (const tool of ['bwrap', 'socat']) fs.writeFileSync(path.join(home, tool), '', { mode: 0o700 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const active = create({ mode: 'read-only' });
    await active.configureDelegation({ url: 'http://127.0.0.1:12345/', token: 'private-test-token' });
    const result = active.execute('review');
    await vi.advanceTimersByTimeAsync(1000);
    const args = vi.mocked(spawn).mock.calls[0][1] as string[];
    const servers = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers;
    const permissions = JSON.parse(args[args.indexOf('--settings') + 1]).permissions;
    expect(permissions.allow).toHaveLength(5);
    expect(permissions.allow).toContain('mcp__remote-cli-delegation__remote_cli_integrate');
    expect(permissions.allow).toContain('mcp__remote-cli-delegation__remote_cli_delegate');
    expect(permissions.ask).toContain('Write');
    expect(servers['remote-cli-approval']).toBeDefined();
    expect(servers['remote-cli-delegation'].env.REMOTE_CLI_DELEGATION_TOKEN).toBe('private-test-token');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(log.mock.calls.flat().join(' ')).not.toContain('private-test-token');
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', subtype: 'success' }) + '\n'));
    await result;
  });

  it('keeps a delegated worker output scoped to callbacks instead of global user notifications', async () => {
    const started = vi.spyOn(claudeCodeHooks, 'notifyTaskStarted');
    const completed = vi.spyOn(claudeCodeHooks, 'notifyTaskCompleted');
    const notification = vi.spyOn(claudeCodeHooks, 'notifyTaskNotification');
    executor = createExecutor(new DirectoryGuard([home]), { type: 'claude-persistent' }, home,
      'delegate-test', undefined, undefined, { lifecycleHooks: false }) as ClaudePersistentExecutor;
    const stream = vi.fn();
    const result = executor.execute('Review a file', { onStream: stream });
    await vi.advanceTimersByTimeAsync(1000);
    for (const message of [
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Worker answer' }] } },
      { type: 'system', subtype: 'task_notification', task_id: 'background', status: 'completed', summary: 'Done' },
      { type: 'result', subtype: 'success' },
    ]) child.stdout.emit('data', Buffer.from(JSON.stringify(message) + '\n'));
    await expect(result).resolves.toMatchObject({ success: true, output: expect.stringContaining('Worker answer') });
    expect(stream).toHaveBeenCalledWith('Worker answer');
    expect(started).not.toHaveBeenCalled();
    expect(completed).not.toHaveBeenCalled();
    expect(notification).not.toHaveBeenCalled();
  });

  it.each(['workspace-write', 'read-only'] as const)('launches %s with mandatory enforcement and approval rules', async mode => {
    for (const tool of ['bwrap', 'socat']) fs.writeFileSync(path.join(home, tool), '', { mode: 0o700 });
    const result = create({ mode }).execute('write a file');
    await vi.advanceTimersByTimeAsync(1000);
    const args = vi.mocked(spawn).mock.calls[0][1] as string[];
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('default');
    expect(args).not.toContain('--dangerously-skip-permissions');
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    expect(settings.sandbox.failIfUnavailable).toBe(true);
    expect(settings.sandbox.network).toEqual({ allowedDomains: ['*'] });
    if (mode === 'workspace-write') {
      expect(settings.permissions.ask).not.toContain('Write');
      expect(settings.hooks.PreToolUse[0].matcher).toBe('^(Write|Edit|NotebookEdit)$');
      expect(child.stdin.write).not.toHaveBeenCalled();
      (executor as any).handleApprovalSocketRequest({ type: 'file_policy', token: (executor as any).filePolicyToken, startup: true },
        { end: vi.fn() }, (executor as any).approvalGeneration);
      await vi.advanceTimersByTimeAsync(0);
    } else {
      expect(settings.permissions.ask).toContain('Write');
      expect(settings.hooks).toBeUndefined();
    }
    expect(args).toContain('--permission-prompt-tool');
    expect(child.stdin.write).toHaveBeenCalledOnce();
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', subtype: 'success' }) + '\n'));
    await expect(result).resolves.toMatchObject({ success: true });
  });

  it('does not send queued tasks before the file hook is active', async () => {
    for (const tool of ['bwrap', 'socat']) fs.writeFileSync(path.join(home, tool), '', { mode: 0o700 });
    const active = create({ mode: 'workspace-write' });
    const first = active.execute('first');
    await vi.advanceTimersByTimeAsync(1000);
    const second = active.execute('second');
    await vi.advanceTimersByTimeAsync(0);
    expect(child.stdin.write).not.toHaveBeenCalled();
    (active as any).handleApprovalSocketRequest({ type: 'file_policy', token: (active as any).filePolicyToken, startup: true },
      { end: vi.fn() }, (active as any).approvalGeneration);
    await vi.advanceTimersByTimeAsync(0);
    expect(child.stdin.write).toHaveBeenCalledTimes(1);
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', subtype: 'success' }) + '\n'));
    await first;
    await vi.advanceTimersByTimeAsync(0);
    expect(child.stdin.write).toHaveBeenCalledTimes(2);
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', subtype: 'success' }) + '\n'));
    await second;
  });

  it('fails closed when native settings disable the file hook', async () => {
    for (const tool of ['bwrap', 'socat']) fs.writeFileSync(path.join(home, tool), '', { mode: 0o700 });
    child.stdin.end.mockImplementation(() => child.emit('close', 0, null));
    const result = create({ mode: 'workspace-write' }).execute('write a file');
    await vi.advanceTimersByTimeAsync(11000);
    await expect(result).resolves.toMatchObject({ success: false, error: expect.stringContaining('file checks did not start') });
    expect(child.stdin.write).not.toHaveBeenCalled();
    expect(executor?.isProcessRunning()).toBe(false);
  });

  it('returns a dependency error without spawning or retrying an unsandboxed process', async () => {
    const restricted = create({ mode: 'read-only' });
    await expect(restricted.execute('write a file')).resolves.toMatchObject({
      success: false, error: expect.stringContaining('dependencies missing from PATH: bwrap, socat'),
    });
    await vi.advanceTimersByTimeAsync(10000);
    expect(spawn).not.toHaveBeenCalled();
    expect(restricted.isProcessRunning()).toBe(false);
  });

  function requestApproval(active: ClaudePersistentExecutor, id: string) {
    const socket = Object.assign(new EventEmitter(), { writable: true, destroyed: false, end: vi.fn() });
    (active as any).handleApprovalSocketRequest({ id, tool_name: 'Write', input: { file_path: path.join(home, 'output') } },
      socket, (active as any).approvalGeneration);
    return socket;
  }

  it('denies unattended approval fallbacks immediately and reports only once per turn', async () => {
    for (const tool of ['bwrap', 'socat']) fs.writeFileSync(path.join(home, tool), '', { mode: 0o700 });
    const active = create({ mode: 'read-only' });
    const ready = active.execute('Establish the original chat');
    await vi.advanceTimersByTimeAsync(1000);
    child.stdout.emit('data', Buffer.from('{"type":"system","subtype":"init","session_id":"synthetic-chat"}\n{"type":"result","subtype":"success"}\n'));
    await ready;
    const onStream = vi.fn(), onUnattendedInputRequired = vi.fn(), onApprovalResolved = vi.fn();
    const onApprovalRequest = vi.fn().mockReturnValueOnce(false).mockImplementationOnce(() => { throw new Error('Synthetic failure'); });
    const result = active.execute('Scheduled task', { hostScheduleSessionId: 'synthetic-chat', onStream, onUnattendedInputRequired, onApprovalRequest, onApprovalResolved });
    await vi.advanceTimersByTimeAsync(1000);
    for (const id of ['first', 'second']) {
      const socket = requestApproval(active, id);
      expect(JSON.parse(socket.end.mock.calls[0][0])).toMatchObject({ id, behavior: 'deny' });
      expect(onApprovalResolved).toHaveBeenCalledWith(id, 'denied');
      expect(active.isWaitingInput()).toBe(false);
    }
    expect(onUnattendedInputRequired).toHaveBeenCalledOnce();
    expect(onStream).not.toHaveBeenCalled();
    child.stdout.emit('data', Buffer.from('{"type":"result","subtype":"success"}\n'));
    await result;

    const followup = active.execute('Interactive task', { onStream });
    await vi.advanceTimersByTimeAsync(0);
    const socket = requestApproval(active, 'interactive');
    expect(onStream).toHaveBeenCalledWith(expect.stringContaining('Reply yes or no'));
    expect(active.sendInput('yes')).toBe(true);
    expect(JSON.parse(socket.end.mock.calls[0][0]).behavior).toBe('allow');
    child.stdout.emit('data', Buffer.from('{"type":"result","subtype":"success"}\n'));
    await followup;
  });

  it.each(['approve', 'deny'] as const)('keeps a routed standalone scheduled approval available for %s', async action => {
    for (const tool of ['bwrap', 'socat']) fs.writeFileSync(path.join(home, tool), '', { mode: 0o700 });
    const active = create({ mode: 'read-only' });
    const onUnattendedInputRequired = vi.fn(), onStream = vi.fn();
    const result = active.execute('Scheduled task', { onApprovalRequest: () => true, onUnattendedInputRequired, onStream });
    await vi.advanceTimersByTimeAsync(1000);
    const socket = requestApproval(active, 'routed');
    expect(socket.end).not.toHaveBeenCalled();
    expect(active.sendInput('yes')).toBe(false);
    expect(active.respondToApproval('routed', action)).toBe(true);
    expect(JSON.parse(socket.end.mock.calls[0][0]).behavior).toBe(action === 'approve' ? 'allow' : 'deny');
    expect(onUnattendedInputRequired).not.toHaveBeenCalled();
    expect(onStream).not.toHaveBeenCalled();
    child.stdout.emit('data', Buffer.from('{"type":"result","subtype":"success"}\n'));
    await result;
  });

  it('cancels explicit unattended input without a waiter or user notification', async () => {
    const active = create();
    const onUnattendedInputRequired = vi.fn(), onStream = vi.fn();
    const hook = vi.spyOn(claudeCodeHooks, 'requestUserInput');
    const result = active.execute('Scheduled task', { onUnattendedInputRequired, onStream });
    await vi.advanceTimersByTimeAsync(1000);
    const output = (content: string) => child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'assistant', content }) + '\n'));
    output('Would you like to know more?');
    await vi.advanceTimersByTimeAsync(2100);
    expect(onUnattendedInputRequired).not.toHaveBeenCalled();
    output('\nPress Enter to continue');
    await vi.advanceTimersByTimeAsync(2000);
    expect(onStream).not.toHaveBeenCalledWith(expect.stringContaining('Press Enter'));
    expect(onUnattendedInputRequired).toHaveBeenCalledOnce();
    expect(hook).not.toHaveBeenCalled();
    expect(active.isWaitingInput()).toBe(false);
    expect(active.sendInput('continue')).toBe(false);
    child.stdout.emit('data', Buffer.from('{"type":"result","subtype":"success"}\n'));
    await result;
  });

  it.each(['timeout', 'exit', 'error'] as const)('invalidates pending approvals on command %s', async ending => {
    for (const tool of ['bwrap', 'socat']) fs.writeFileSync(path.join(home, tool), '', { mode: 0o700 });
    const resolved = vi.fn();
    const active = create({ mode: 'read-only' });
    const result = active.execute('write a file', { timeout: 100, onApprovalRequest: () => true, onApprovalResolved: resolved })
      .catch(error => ({ success: false, error: error.message }));
    await vi.advanceTimersByTimeAsync(1000);
    const socket = Object.assign(new EventEmitter(), { destroyed: false, writable: true, end: vi.fn() });
    (active as any).handleApprovalSocketRequest({ id: 'approval', tool_name: 'Write', input: {} }, socket, (active as any).approvalGeneration);
    expect(active.isWaitingInput()).toBe(true);
    if (ending === 'timeout') await vi.advanceTimersByTimeAsync(100);
    else if (ending === 'exit') child.emit('close', 1, null);
    else child.emit('error', new Error('Process failed'));
    await expect(result).resolves.toMatchObject({ success: false });
    expect(JSON.parse(socket.end.mock.calls[0][0])).toMatchObject({ behavior: 'deny' });
    expect(resolved).toHaveBeenCalledWith('approval', 'expired');
    expect(active.respondToApproval('approval', 'approve')).toBe(false);
    expect(active.isWaitingInput()).toBe(false);
  });

  it.each([undefined, { mode: 'danger-full-access' }] as const)('preserves unrestricted execution without sandbox dependencies (%j)', async config => {
    const result = create(config).execute('hello');
    await vi.advanceTimersByTimeAsync(1000);
    const args = vi.mocked(spawn).mock.calls[0][1] as string[];
    expect(args).toContain('--dangerously-skip-permissions');
    expect(args).not.toContain('--permission-mode');
    expect(args).not.toContain('--settings');
    child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', subtype: 'success' }) + '\n'));
    await expect(result).resolves.toMatchObject({ success: true });
  });
});

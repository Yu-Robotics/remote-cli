import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'child_process';
import { buildPiRpcArgs, consumeJsonl, formatPiModelRef, parsePiModelRef } from '../../src/executor/pi/PiTypes';
import { PiClient } from '../../src/executor/pi/PiClient';
import { PiExecutor } from '../../src/executor/PiExecutor';
import { DelegationManager } from '../../src/delegation/DelegationManager';
import { BackendRegistry } from '../../src/delegation/BackendRegistry';
import { DelegationStore } from '../../src/delegation/DelegationStore';
import type { DelegationOwnership } from '../../src/delegation/DelegationOwnership';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';


// These tests supply EventEmitter processes, not OS workers. Native admission and
// containment are exercised by ManagedSpawn.native.test.ts on each native runner.
vi.mock('../../src/executor/ManagedSpawn', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/executor/ManagedSpawn')>();
  const { ownedSpawn } = await import('../../src/delegation/OwnershipRuntime');
  return { ...actual, spawnManaged: (_enabled: boolean, ...args: Parameters<typeof ownedSpawn>) => ownedSpawn(...args) };
});

vi.mock('../../src/delegation/OwnershipRuntime', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/delegation/OwnershipRuntime')>();
  const { syntheticOwnershipRuntime } = await import('../delegation/syntheticOwnershipRuntime');
  return syntheticOwnershipRuntime(actual);
});

vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('child_process')>();
  // Only the Pi transport is synthetic; preserve other child-process APIs.
  return { ...actual, spawn: vi.fn() };
});

describe('Pi RPC helpers', () => {
  it('builds RPC args with session, model, and thinking', () => {
    expect(buildPiRpcArgs({
      command: '/opt/pi',
      approveProject: true,
      sessionDir: '/tmp/pi-store',
      sessionId: 'thread-1',
      sessionName: 'remote-cli-thread-1',
      provider: 'google',
      model: 'gemini-flash',
      thinking: 'high',
    })).toEqual({
      command: '/opt/pi',
      args: [
        '--mode', 'rpc',
        '--approve',
        '--session-dir', '/tmp/pi-store',
        '--session-id', 'thread-1',
        '--name', 'remote-cli-thread-1',
        '--provider', 'google',
        '--model', 'gemini-flash',
        '--thinking', 'high',
      ],
    });
  });

  it('prefers a concrete session file and omits provider when the model already includes one', () => {
    const sessionFile = path.join(os.tmpdir(), 'session.jsonl');
    const sessionDir = path.join(os.tmpdir(), 'pi-store');
    expect(buildPiRpcArgs({
      approveProject: false,
      sessionFile,
      sessionDir,
      sessionId: 'ignored',
      provider: 'google',
      model: 'anthropic/claude-sonnet-4',
    })).toEqual({
      command: 'pi',
      args: [
        '--mode', 'rpc',
        '--no-approve',
        '--session-dir', sessionDir,
        '--session', sessionFile,
        '--model', 'anthropic/claude-sonnet-4',
      ],
    });
  });

  it('splits JSONL on LF only and keeps Unicode line separators inside the record', () => {
    const record = `{"text":"hello\u2028world"}`;
    const { lines, rest } = consumeJsonl(`${record}\n{"ok":true}\npartial`);
    expect(lines).toEqual([record, '{"ok":true}']);
    expect(rest).toBe('partial');
    expect(JSON.parse(lines[0]).text).toContain('\u2028');
  });

  it('parses and formats provider/model refs', () => {
    expect(parsePiModelRef('anthropic/claude-sonnet-4')).toEqual({
      provider: 'anthropic',
      modelId: 'claude-sonnet-4',
    });
    expect(parsePiModelRef('gemini-flash')).toEqual({ modelId: 'gemini-flash' });
    expect(formatPiModelRef({ id: 'claude-sonnet-4', provider: 'anthropic' })).toBe('anthropic/claude-sonnet-4');
  });
});

describe('PiClient process lifecycle', () => {
  function isolatedHome(prefix: string) {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    return home;
  }

  afterEach(() => {
    vi.mocked(spawn).mockReset();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each(['restart', 'adopted', 'missing-history', 'wrong-header', 'wrong-pointer', 'during-start',
    'during-state', 'native-substitution', 'before-prompt', 'process-exit'])(
    'pins a scheduled occurrence to the saved Pi history and verified RPC process (%s)', async scenario => {
      const home = isolatedHome('pi-host-schedule-');
      const cwd = path.join(home, 'project');
      fs.mkdirSync(cwd);
      const base = path.join(home, 'pointers');
      const store = path.join(base, 'store');
      fs.mkdirSync(store, { recursive: true });
      const pointerFile = path.join(base, 'thread.json');
      const sessionFile = path.join(scenario === 'adopted' ? home : store, 'history.jsonl');
      const id = 'synthetic-original';
      const pointer = { sessionFile, id, ...(scenario === 'adopted' && { cwd, adopted: true }) };
      const savePointer = (nextId: string) => fs.writeFileSync(pointerFile, JSON.stringify({ ...pointer, id: nextId }));
      savePointer(id);
      fs.writeFileSync(sessionFile, JSON.stringify({ type: 'session', id, cwd }) + '\n');
      const commands: string[] = [];
      const proc = Object.assign(new EventEmitter(), {
        exitCode: null as number | null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
        stdin: { on: vi.fn(), end: vi.fn(), writable: true, destroyed: false, write: vi.fn((line: string) => {
          const command = JSON.parse(line);
          commands.push(command.type);
          queueMicrotask(() => {
            if (command.type === 'get_state' && scenario === 'during-state') savePointer('changed');
            const emit = (event: object) => proc.stdout.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
            emit({ type: 'response', id: command.id, command: command.type, success: true,
              data: { sessionId: scenario === 'native-substitution' ? 'changed' : id, sessionFile } });
            if (command.type === 'prompt') {
              emit({ type: 'agent_start' });
              emit({ type: 'agent_end', messages: [{ role: 'assistant', content: 'Scheduled result' }] });
              emit({ type: 'agent_settled' });
            }
          });
          return true;
        }) },
        kill: () => { proc.exitCode = 0; proc.emit('exit', 0); proc.emit('close', 0); return true; },
      });
      vi.mocked(spawn).mockReturnValue(proc as any);
      const open = () => new PiExecutor(new DirectoryGuard([home]), { threadId: 'thread', initialWorkingDirectory: cwd,
        sessionBaseDir: base, clientFactory: launch => {
          const client = new PiClient(launch);
          if (scenario === 'during-start') {
            const start = client.start.bind(client);
            vi.spyOn(client, 'start').mockImplementationOnce(async beforeStart => {
              await Promise.resolve(); savePointer('changed'); await start(beforeStart);
            });
          }
          return client;
        } });
      const previous = open();
      let executor: PiExecutor | undefined;
      try {
        previous.checkHostScheduleSession(id);
        await previous.destroy();
        executor = open();
        executor.checkHostScheduleSession(id);
        expect(spawn).not.toHaveBeenCalled();
        if (scenario === 'wrong-pointer') savePointer('changed');
        if (scenario === 'missing-history') fs.unlinkSync(sessionFile);
        if (scenario === 'wrong-header') fs.writeFileSync(sessionFile, JSON.stringify({ type: 'session', cwd, id: 'changed' }));
        const result = await executor.execute('Scheduled prompt', { hostScheduleSessionId: id, resolvePrompt: actual => {
          expect(actual).toBe(id);
          if (scenario === 'before-prompt') savePointer('changed');
          if (scenario === 'process-exit') proc.kill();
          return 'Scheduled prompt';
        } });
        if (scenario === 'restart' || scenario === 'adopted') {
          expect(result).toMatchObject({ success: true, output: 'Scheduled result' });
          expect(commands).toEqual(['get_state', 'prompt']);
        } else {
          expect(result.success).toBe(false);
          expect(commands).toEqual(['wrong-pointer', 'missing-history', 'wrong-header', 'during-start'].includes(scenario) ? [] : ['get_state']);
        }
        if (commands.length) {
          expect(spawn).toHaveBeenCalledTimes(1);
          const argv = vi.mocked(spawn).mock.calls[0][1] as string[];
          expect(argv[argv.indexOf('--session') + 1]).toBe(sessionFile);
          expect(argv).not.toContain('--session-id');
        } else expect(spawn).not.toHaveBeenCalled();
        const pointerChanged = ['wrong-pointer', 'during-state', 'during-start', 'before-prompt'].includes(scenario);
        expect(JSON.parse(fs.readFileSync(pointerFile, 'utf8'))).toEqual({ ...pointer, id: pointerChanged ? 'changed' : id });
      } finally {
        await executor?.destroy();
        await previous.destroy();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

  it.each(['destroy', 'abort'] as const)('awaits native connection rollback on %s without restarting Pi for identity or abort RPCs', async action => {
    const project = isolatedHome('pi-connect-stop-');
    const sessionFile = path.join(project, 'native.jsonl');
    fs.writeFileSync(sessionFile, '{"type":"session","id":"native-synthetic"}\n');
    const processes: any[] = [];
    vi.mocked(spawn).mockImplementation(() => {
      const proc = Object.assign(new EventEmitter(), {
        stdin: { end: vi.fn(), write: vi.fn(), destroyed: false, writable: true, on: vi.fn() },
        stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null as number | null, signalCode: null,
        kill: vi.fn(() => {
          queueMicrotask(() => { proc.exitCode = 0; proc.emit('exit', 0, null); proc.emit('close', 0, null); });
          return true;
        }),
      });
      processes.push(proc);
      return proc as any;
    });
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const executor = new PiExecutor(new DirectoryGuard([project]), {
      initialWorkingDirectory: project, sessionBaseDir: path.join(project, 'pointers'), threadId: 'thread-synthetic',
      clientFactory: launch => {
        const client = new PiClient({ ...launch, killEscalationMs: 100, requestTimeoutMs: 100 });
        const start = client.start.bind(client);
        vi.spyOn(client, 'start').mockImplementationOnce(async () => { await start(); entered(); await gate; });
        return client;
      },
    });
    const adopting = executor.adoptNativeSession({ sessionId: 'native-synthetic', sessionFile });
    let stopping: Promise<void | boolean> | undefined;
    let stopped = false;
    try {
      await started;
      stopping = executor[action]().then(result => { stopped = true; return result; });
      await vi.waitFor(() => expect(processes[0].exitCode).toBe(0));
      expect(stopped).toBe(false);
      release();
      const result = await stopping;
      if (action === 'abort') expect(result).toBe(true);
      expect(await adopting).toMatchObject({ success: false, error: expect.stringContaining('cancelled') });
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(processes.every(proc => proc.exitCode !== null)).toBe(true);
      expect(processes[0].stdin.write).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(project, 'pointers', 'thread-synthetic.json'))).toBe(false);
    } finally {
      release();
      await adopting;
      for (const proc of processes) { proc.exitCode = 0; proc.emit('exit', 0, null); }
      await stopping;
      await executor.destroy();
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  it.each([false, true])('preserves ordinary environment inheritance and strips managed worker credentials: %s', async delegationWorker => {
    vi.stubEnv('REMOTE_CLI_DELEGATION_URL', 'http://127.0.0.1:12345/');
    vi.stubEnv('REMOTE_CLI_DELEGATION_TOKEN', 'parent-test-token');
    const proc = Object.assign(new EventEmitter(), {
      stdin: { end: vi.fn(), write: vi.fn(), destroyed: false, writable: true, on: vi.fn() },
      stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null as number | null, signalCode: null,
      kill: vi.fn(() => { setImmediate(() => { proc.exitCode = 0; proc.emit('exit', 0, null); proc.emit('close', 0, null); }); return true; }),
    });
    vi.mocked(spawn).mockReturnValue(proc as any);
    const client = new PiClient({ command: 'pi', delegationWorker });
    try {
      await client.start();
      const launch = vi.mocked(spawn).mock.calls.at(-1)!;
      expect(launch[2]?.detached).toBe(delegationWorker && process.platform !== 'win32' ? true : undefined);
      expect(launch[1]).not.toContain('--extension');
      expect(launch[2]?.env?.REMOTE_CLI_DELEGATION_TOKEN).toBe(delegationWorker ? undefined : 'parent-test-token');
      expect(launch[2]?.env?.REMOTE_CLI_DELEGATION_URL).toBe(delegationWorker ? undefined : 'http://127.0.0.1:12345/');
    } finally { await client.stop(); }
    if (delegationWorker) await expect(client.waitForManagedProcessGroupExit()).rejects.toThrow();
  });

  it('does not resolve stop until the child process exits', async () => {
    const proc = new EventEmitter() as EventEmitter & {
      stdin: { end: () => void; write: () => boolean; destroyed: boolean; writable: boolean; on: () => void };
      stdout: EventEmitter;
      stderr: EventEmitter;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      kill: ReturnType<typeof vi.fn>;
    };
    proc.stdin = { end: vi.fn(), write: vi.fn(), destroyed: false, writable: true, on: vi.fn() };
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.exitCode = null;
    proc.signalCode = null;
    proc.kill = vi.fn();
    vi.mocked(spawn).mockReturnValue(proc as any);

    const client = new PiClient({ command: 'pi', killEscalationMs: 200 });
    expect(client.runningProcessIdentity()).toBeUndefined();
    await client.start();
    expect(client.runningProcessIdentity()).toBe(proc);
    const request = client.bindRunningProcess();
    let stopped = false;
    const stopping = client.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(proc.kill).toHaveBeenCalled();
    expect(stopped).toBe(false);
    expect(client.runningProcessIdentity()).toBeUndefined();
    expect(client.isOfflineSettingsIdle()).toBe(false); // Missing transport is not exit proof.
    await expect(request({ type: 'get_state' })).rejects.toThrow('exited');
    expect(spawn).toHaveBeenCalledOnce();
    proc.exitCode = 0;
    proc.emit('exit', 0, null);
    proc.emit('close', 0, null);
    await stopping;
    expect(client.isRunning()).toBe(false);
    expect(client.isOfflineSettingsIdle()).toBe(true);
  });

  it('rejects an unconfirmed stop when the process never exits', async () => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: { end: vi.fn(), write: vi.fn(), destroyed: false, writable: true, on: vi.fn() },
      stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, signalCode: null,
      kill: vi.fn(() => true),
    });
    vi.mocked(spawn).mockReturnValue(proc as any);
    const client = new PiClient({ command: 'pi', killEscalationMs: 10 });
    await client.start();
    const firstStop = client.stop();
    const secondStop = client.stop();
    await expect(firstStop).rejects.toThrow('exit could not be confirmed');
    await expect(secondStop).rejects.toThrow('exit could not be confirmed');
    expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('keeps an unconfirmed exit failed across later stop calls until exit is observed', async () => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: { end: vi.fn(), write: vi.fn(), destroyed: false, writable: true, on: vi.fn() },
      stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null as number | null, signalCode: null,
      kill: vi.fn(() => true),
    });
    vi.mocked(spawn).mockReturnValue(proc as any);
    const client = new PiClient({ command: 'pi', killEscalationMs: 10 });
    await client.start();
    await expect(client.stop()).rejects.toThrow('exit could not be confirmed');
    await expect(client.stop()).rejects.toThrow('exit could not be confirmed');
    await expect(client.start()).rejects.toThrow('exit could not be confirmed');
    expect(spawn).toHaveBeenCalledTimes(1);
    proc.exitCode = 0;
    proc.emit('exit', 0, null);
    await expect(client.stop()).resolves.toBeUndefined();
    await expect(client.start()).resolves.toBeUndefined();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('reports an unconfirmed shutdown through waitForExit', async () => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: { end: vi.fn(), write: vi.fn(), destroyed: false, writable: true, on: vi.fn() },
      stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null as number | null, signalCode: null,
      kill: vi.fn(() => true),
    });
    vi.mocked(spawn).mockReturnValue(proc as any);
    const client = new PiClient({ command: 'pi', killEscalationMs: 10 });
    expect(client.isOfflineSettingsIdle()).toBe(true);
    await client.start();
    expect(client.isOfflineSettingsIdle()).toBe(false);
    await expect(client.stop()).rejects.toThrow('exit could not be confirmed');
    await expect(client.waitForExit()).rejects.toThrow('exit could not be confirmed');
    expect(client.isRunning()).toBe(false);
    expect(client.isOfflineSettingsIdle()).toBe(false);
    proc.exitCode = 0;
    proc.emit('exit', 0, null);
    await expect(client.waitForExit()).resolves.toBeUndefined();
    expect(client.isOfflineSettingsIdle()).toBe(true);
  });

  it('keeps a session reset blocked until the previous Pi process actually exits', async () => {
    const project = isolatedHome('pi-reset-stop-');
    const processes: Array<ReturnType<typeof createProcess>> = [];
    function createProcess() {
      const proc = Object.assign(new EventEmitter(), {
        stdin: {
          end: vi.fn(), destroyed: false, writable: true, on: vi.fn(),
          write: vi.fn((line: string) => {
            const command = JSON.parse(line);
            queueMicrotask(() => proc.stdout.emit('data', Buffer.from(JSON.stringify({
              type: 'response', id: command.id, command: command.type, success: true,
              data: command.type === 'get_state' ? { sessionId: 'pi-session' } : { models: [] },
            }) + '\n')));
            return true;
          }),
        },
        stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null as number | null, signalCode: null,
        kill: vi.fn(() => true),
      });
      processes.push(proc);
      return proc;
    }
    vi.mocked(spawn).mockImplementation(() => createProcess() as any);
    const executor = new PiExecutor(new DirectoryGuard([project]), {
      initialWorkingDirectory: project, sessionBaseDir: path.join(project, 'sessions'), threadId: 'ordinary',
      clientFactory: launch => new PiClient({ ...launch, killEscalationMs: 10 }),
    });
    try {
      await executor.listModels();
      const previous = processes[0];
      executor.resetContext();
      await expect(executor.listModels()).rejects.toThrow('exit could not be confirmed');
      expect(spawn).toHaveBeenCalledTimes(1);
      executor.resetContext();
      await expect(executor.execute('Continue')).resolves.toMatchObject({
        success: false, error: expect.stringContaining('exit could not be confirmed'),
      });
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(previous.exitCode).toBeNull();
      previous.exitCode = 0;
      previous.emit('exit', 0, null);
      await expect(executor.listModels()).resolves.toEqual([]);
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally {
      for (const proc of processes) { proc.exitCode = 0; proc.emit('exit', 0, null); }
      await executor.destroy();
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  it('keeps a delegated Pi workspace blocked after abort and repeated cleanup fail', async () => {
    const home = isolatedHome('delegated-pi-home-');
    const project = path.join(home, 'project');
    fs.mkdirSync(project);
    const guard = new DirectoryGuard([project]);
    const proc = Object.assign(new EventEmitter(), {
      stdin: {
        end: vi.fn(), destroyed: false, writable: true, on: vi.fn(),
        write: vi.fn((line: string) => {
          const command = JSON.parse(line);
          if (command.type === 'abort') throw new Error('Abort RPC failed');
          if (command.type !== 'prompt') {
            queueMicrotask(() => proc.stdout.emit('data', Buffer.from(JSON.stringify({
              type: 'response', id: command.id, command: command.type, success: true,
              data: command.type === 'get_state' ? { sessionId: 'pi-worker' } : undefined,
            }) + '\n')));
          }
          return true;
        }),
      },
      stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null as number | null, signalCode: null,
      kill: vi.fn(() => true),
    });
    vi.mocked(spawn).mockReturnValue(proc as any);
    const factory = vi.fn((_guard, _config, cwd, threadId) => new PiExecutor(guard, {
      initialWorkingDirectory: cwd, threadId, delegationWorker: true, sessionBaseDir: path.join(project, 'sessions'),
      clientFactory: launch => new PiClient({ ...launch, killEscalationMs: 10 }),
    }));
    const manager = new DelegationManager(guard, factory as any, new BackendRegistry(async () => '1.0'),
      new DelegationStore(path.join(project, 'records')), 1000, 2000);
    try {
      const scope = manager.begin({
        thread: { id: 'owner', name: 'default', workingDirectory: project, sessionId: null,
          createdAt: 0, lastActiveAt: 0 },
        cwd: project, messageId: 'message-1', backend: 'claude', config: { type: 'auto' },
        onToolUse: vi.fn(), onToolResult: vi.fn(), onNotice: vi.fn(), onApproval: vi.fn(() => true),
        onApprovalResolved: vi.fn(),
      });
      const started = await scope.invoke('remote_cli_delegate', { backend: 'pi', objective: 'Wait' }, 'start') as { taskId: string };
      await vi.waitFor(() => expect(proc.stdin.write).toHaveBeenCalledWith(expect.stringContaining('"type":"prompt"')));
      const result = await scope.invoke('remote_cli_cancel', { taskId: started.taskId }, 'cancel');
      expect(result).toMatchObject({ state: 'interrupted' });
      expect(manager.blocksWorkspace(project, 'other')).toBe(true);
      expect(proc.exitCode).toBeNull();
      await expect(manager.destroy()).rejects.toThrow('storage ownership was retained');
    } finally {
      proc.exitCode = 0;
      proc.emit('exit', 0, null);
      proc.emit('close', 0, null);
      try {
        // Stop admission and maintenance even if an earlier assertion failed.
        await manager.destroy().catch(error => {
          if (!(error instanceof Error) || !error.message.includes('storage ownership was retained')) throw error;
        });
        for (const result of factory.mock.results) {
          if (result.type === 'return') await result.value.destroy();
        }
        // The manager deliberately keeps a quarantined workspace blocked until
        // restart. Release only this isolated fixture's lock after the fake
        // child exits; do not turn production quarantine into automatic reuse.
        await (manager as unknown as { ownership: DelegationOwnership }).ownership.release();
      }
      finally { fs.rmSync(home, { recursive: true, force: true }); }
    }
  });

  it('does not treat a failed kill signal as a confirmed process exit', async () => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: { end: vi.fn(), write: vi.fn(), destroyed: false, writable: true, on: vi.fn() },
      stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, signalCode: null,
      kill: vi.fn(() => { throw new Error('Signal failed'); }),
    });
    vi.mocked(spawn).mockReturnValue(proc as any);
    const client = new PiClient({ command: 'pi', killEscalationMs: 10 });
    await client.start();
    await expect(client.stop()).rejects.toThrow('exit could not be confirmed');
  });
});

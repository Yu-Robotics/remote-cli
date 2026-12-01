import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import syncFs, { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { cleanupDelegatedWorkerLane, clearDelegatedWorkerContext } from '../../src/delegation/DelegatedWorkerLaneCleanup';
import { workerLaneExecutorId, type DelegatedWorkerLane } from '../../src/delegation/DelegatedWorkerSessionStore';

function lane(backend: DelegatedWorkerLane['backend']): DelegatedWorkerLane {
  const id = randomUUID();
  return {
    id,
    executorThreadId: workerLaneExecutorId(id),
    threadId: 'parent-thread',
    backend,
    workingDirectory: path.join(os.tmpdir(), 'synthetic-workspace'),
    workspaceGeneration: 0,
    state: 'dirty',
    createdAt: 1,
    updatedAt: 1,
    cleanupPending: true,
  };
}

describe('cleanupDelegatedWorkerLane', () => {
  let home: string;

  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'delegated-worker-cleanup-')));
  });

  afterEach(async () => {
    await fs.rm(home, { recursive: true, force: true });
  });

  it('removes only the synthetic Codex pointer and sandbox state', async () => {
    const worker = lane('codex');
    const root = path.join(home, '.remote-cli');
    const workerPointer = path.join(root, 'codex-sessions', `${worker.executorThreadId}.json`);
    const directPointer = path.join(root, 'codex-sessions', 'direct-thread.json');
    const sandbox = path.join(root, 'codex-sandbox', `${worker.executorThreadId}.json`);
    await fs.mkdir(path.dirname(workerPointer), { recursive: true });
    await fs.mkdir(path.dirname(sandbox), { recursive: true });
    await Promise.all([
      fs.writeFile(workerPointer, '{"id":"worker"}'),
      fs.writeFile(directPointer, '{"id":"direct"}'),
      fs.writeFile(sandbox, '{}'),
    ]);

    await cleanupDelegatedWorkerLane(worker, home);

    await expect(fs.access(workerPointer)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(sandbox)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.readFile(directPointer, 'utf8')).resolves.toContain('direct');
  });

  it('removes only a DSH worker pointer and pending compact summary', async () => {
    const worker = lane('dsh');
    const directory = path.join(home, '.remote-cli', 'dsh-sessions');
    await fs.mkdir(directory, { recursive: true });
    const pointer = path.join(directory, `${worker.executorThreadId}.json`);
    const summary = path.join(directory, `${worker.executorThreadId}.handoff.json`);
    const direct = path.join(directory, 'direct-thread.json');
    await Promise.all([pointer, summary, direct].map(file => fs.writeFile(file, '{}')));
    await cleanupDelegatedWorkerLane(worker, home);
    await expect(fs.stat(pointer)).rejects.toThrow();
    await expect(fs.stat(summary)).rejects.toThrow();
    expect(await fs.readFile(direct, 'utf8')).toBe('{}');
  });

  it('retains Pi native files for the durable reset queue even inside the managed store', async () => {
    const worker = lane('pi');
    const root = path.join(home, '.remote-cli');
    const pointer = path.join(root, 'pi-sessions', `${worker.executorThreadId}.json`);
    const owned = path.join(root, 'pi-sessions', 'store', `${worker.executorThreadId}.jsonl`);
    const external = path.join(home, 'outside.jsonl');
    await fs.mkdir(path.dirname(owned), { recursive: true });
    await Promise.all([
      fs.writeFile(pointer, JSON.stringify({ sessionFile: owned })),
      fs.writeFile(owned, 'worker history'),
      fs.writeFile(external, 'external history'),
    ]);

    await cleanupDelegatedWorkerLane(worker, home);

    await expect(fs.access(pointer)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.readFile(owned, 'utf8')).resolves.toBe('worker history');
    await expect(fs.readFile(external, 'utf8')).resolves.toBe('external history');
  });

  it('retains AGY worker home files when exit is unproven even if the pointer is absent, and erases once group exit is confirmed (L6)', async () => {
    const worker = lane('agy');
    const laneHome = path.join(home, '.remote-cli', 'agy-homes', worker.executorThreadId);
    const history = path.join(laneHome, 'native-conversation.db');
    await fs.mkdir(laneHome, { recursive: true });
    const bytes = Buffer.from('unproven agy worker history bytes\n');
    await fs.writeFile(history, bytes);

    await cleanupDelegatedWorkerLane(worker, home);
    expect(await fs.readFile(history)).toEqual(bytes);

    await cleanupDelegatedWorkerLane({ ...worker, nativeGroupExitGeneration: 0 }, home);
    await expect(fs.stat(laneHome)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('retains AGY worker files without throwing when observational retention checks hit EACCES/EIO (C5)', async () => {
    const worker = lane('agy');
    const laneHome = path.join(home, '.remote-cli', 'agy-homes', worker.executorThreadId);
    const pointer = path.join(home, '.remote-cli', 'agy-sessions', `${worker.executorThreadId}.json`);
    const history = path.join(laneHome, 'history.db');
    await fs.mkdir(laneHome, { recursive: true });
    await fs.mkdir(path.dirname(pointer), { recursive: true });
    const historyBytes = Buffer.from('retained-on-io-error\n');
    const pointerBytes = Buffer.from(JSON.stringify({ id: 'legacy-worker' }));
    await fs.writeFile(history, historyBytes);
    await fs.writeFile(pointer, pointerBytes);

    const origReaddir = syncFs.readdirSync;
    const spy = vi.spyOn(syncFs, 'readdirSync').mockImplementation(((target: any, ...rest: any[]) => {
      if (String(target) === laneHome) throw Object.assign(new Error('Simulated EACCES'), { code: 'EACCES' });
      return (origReaddir as any)(target, ...rest);
    }) as typeof syncFs.readdirSync);
    try {
      await expect(cleanupDelegatedWorkerLane(worker, home)).resolves.toBeUndefined();
      expect(await fs.readFile(history)).toEqual(historyBytes);
      expect(await fs.readFile(pointer)).toEqual(pointerBytes);
    } finally {
      spy.mockRestore();
    }
  });

  it('clears AGY worker context across hardlink, >64 KiB JSON, valid symlink, and dangling symlink without modifying external targets (C1)', async () => {
    const worker = lane('agy');
    const sessionsDir = path.join(home, '.remote-cli', 'agy-sessions');
    await fs.mkdir(sessionsDir, { recursive: true });
    const pointer = path.join(sessionsDir, `${worker.executorThreadId}.json`);

    // Hardlink
    const hardlinkTarget = path.join(home, 'external-worker-hardlink.json');
    const hardlinkBytes = Buffer.from(JSON.stringify({ id: 'worker-hardlink', transport: 'acp' }));
    await fs.writeFile(hardlinkTarget, hardlinkBytes);
    await fs.link(hardlinkTarget, pointer);
    await clearDelegatedWorkerContext(worker, home);
    await expect(fs.lstat(pointer)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(hardlinkTarget)).toEqual(hardlinkBytes);

    // Oversized >64 KiB JSON
    await fs.writeFile(pointer, JSON.stringify({ id: 'worker-large', transport: 'acp', pad: 'z'.repeat(70 * 1024) }));
    await clearDelegatedWorkerContext(worker, home);
    await expect(fs.lstat(pointer)).rejects.toMatchObject({ code: 'ENOENT' });

    // Valid symlink & dangling symlink (when filesystem allows symlink creation)
    const symlinkTarget = path.join(home, 'external-worker-symlink.json');
    const symlinkBytes = Buffer.from(JSON.stringify({ id: 'worker-symlink', transport: 'acp' }));
    await fs.writeFile(symlinkTarget, symlinkBytes);
    let symlinksSupported = true;
    try {
      await fs.symlink(symlinkTarget, pointer, 'file');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) symlinksSupported = false;
      else throw error;
    }
    if (symlinksSupported) {
      await clearDelegatedWorkerContext(worker, home);
      await expect(fs.lstat(pointer)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readFile(symlinkTarget)).toEqual(symlinkBytes);

      await fs.symlink(path.join(home, 'nonexistent-worker-target.json'), pointer, 'file');
      await clearDelegatedWorkerContext(worker, home);
      await expect(fs.lstat(pointer)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });
});

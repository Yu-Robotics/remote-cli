import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import { cleanupFixture, read, write, exists } from './cleanupFixture';
import { randomUUID } from 'crypto';
import { spawn, execFileSync } from 'child_process';
import { once } from 'events';
import { inspectPartialReclaim } from '../../src/delegation/PartialReclaimRecovery';
import { DelegationManager } from '../../src/delegation/DelegationManager';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';
import { runGit, gitText } from '../../src/delegation/GitCheckpoint';
import { permitsFailedWorkspaceDisposal, permitsWorkspaceReclamation } from '../../src/delegation/WorkspaceExitProof';
import { isIdentityOnlyNativeHold, NATIVE_IDENTITY_HOLD_REASON } from '../../src/delegation/NativeSessionDeletion';
import { readCleanupFile, writeExclusiveCleanupFile } from '../../src/delegation/ExclusiveCleanupFile';

describe('exact retired workspace authority', () => {
  const base: any = { state: 'dirty', contextGeneration: 7, shutdownConfirmedGeneration: 7, nativeGroupExitGeneration: 7,
    nativeDeleteRequested: true, nativeDeletion: { state: 'deleted', reason: 'Synthetic completed deletion' } };
  it('accepts a ready exact-exit lane only for successful reclamation', () => {
    expect(permitsWorkspaceReclamation({ ...base, state: 'ready' })).toBe(true);
    expect(permitsFailedWorkspaceDisposal({ ...base, state: 'ready' })).toBe(false);
  });
  it('separates native history identity holds from failed-output disposal', () => {
    expect(permitsFailedWorkspaceDisposal(base)).toBe(true);
    const held = { ...base, nativeDeletion: { state: 'held', reason: NATIVE_IDENTITY_HOLD_REASON } };
    expect(permitsWorkspaceReclamation(held)).toBe(true);
    expect(permitsFailedWorkspaceDisposal(held)).toBe(false);
    expect(isIdentityOnlyNativeHold({ state: 'held', reason: 'other', code: 'missing-or-conflicting-identity' })).toBe(true);
    expect(isIdentityOnlyNativeHold({ state: 'held', reason: NATIVE_IDENTITY_HOLD_REASON + '.' })).toBe(false);
  });
  it.each([{ nativeGroupExitGeneration: 6 }, { shutdownConfirmedGeneration: undefined }, { contextResetPending: true },
    { nativeMaintenanceExitUnconfirmed: true }, { nativeHistoryExitUnconfirmed: true }, { state: 'running' }, { state: 'preparing' },
    { nativeDeletion: { state: 'pending', reason: 'Synthetic pending' } },
    { nativeDeleteRequested: false, nativeDeletion: { state: 'waiting-exit', reason: 'Synthetic waiting' } },
    { nativeDeleteRequested: false, nativeDeletion: { state: 'uncertain', reason: 'Synthetic uncertainty' } }, { nativeDeletion: { state: 'held', reason: 'unknown' } }])('refuses uncertain authority %j', change => {
    expect(permitsWorkspaceReclamation({ ...base, ...change })).toBe(false);
    expect(permitsFailedWorkspaceDisposal({ ...base, ...change })).toBe(false);
  });
});

describe.skipIf(process.platform !== 'linux')('real immutable partial reclamation', { timeout: 60_000 }, () => {
  let f: Awaited<ReturnType<typeof cleanupFixture>>;
  beforeEach(async () => { f = await cleanupFixture(); });
  afterEach(async () => { await f.close(); });
  async function partial() {
    const a = await f.collect(), w = await read(f.workspaceFile);
    w.checkoutState = 'reclaiming'; w.reclamation = { taskId: a.taskId, output: a.output, tree: a.tree };
    await write(f.workspaceFile, w);
    const registration = (await fs.readFile(path.join(w.directory, '.git'), 'utf8')).trim().slice(8);
    await fs.unlink(path.join(w.directory, '.git')); await fs.rm(registration, { recursive: true });
    await fs.unlink(path.join(w.directory, 'source.txt'));
    return { a, w };
  }
  it('removes a byte-verified remaining subset with immutable attributes and preserves artifacts', async () => {
    const { a, w } = await partial();
    await fs.writeFile(path.join(f.root, 'sentinel'), 'native sentinel');
    await fs.writeFile(path.join(f.root, 'unrelated'), 'independent');
    // Changing the source index attributes cannot change the saved immutable attribute interpretation.
    await fs.writeFile(path.join(f.root, 'not-repository'), 'safe');
    await fs.writeFile(path.join(f.root, '.gitattributes'), '* filter=unknown\n');
    await runGit(f.root, ['add', '.gitattributes']);
    const sourceIndex = await fs.readFile(path.join(f.root, '.git', 'index'));
    await fs.writeFile(path.join(w.directory, 'extra.txt'), 'disposable');
    expect(await f.manager.reclaim(a.taskId)).toBe(true);
    expect(await exists(w.directory)).toBe(false);
    expect((await read(f.workspaceFile)).checkoutState).toBe('reclaimed');
    expect(await read(f.artifactFile)).toEqual(a);
    expect(await fs.readFile(path.join(f.root, '.git', 'index'))).toEqual(sourceIndex);
    expect(await f.manager.reclaim(a.taskId)).toBe(false);
    expect(await fs.readFile(path.join(f.root, 'sentinel'), 'utf8')).toBe('native sentinel');
  });
  it.each(['bytes', 'mode', 'symlink', 'hardlink', 'generation', 'intent', 'ref', 'inode', 'nested'])('holds partial %s without deleting output', async kind => {
    const { a, w } = await partial(), file = path.join(w.directory, 'nested', 'local.txt');
    if (kind === 'bytes') await fs.appendFile(file, 'independent edit');
    if (kind === 'mode') await fs.chmod(file, 0o755);
    if (kind === 'symlink') { await fs.unlink(file); await fs.symlink(path.join(f.root, 'source.txt'), file); }
    if (kind === 'hardlink') { await fs.unlink(file); await fs.link(path.join(f.root, 'source.txt'), file); }
    if (kind === 'generation') await write(f.workerFile, { ...await read(f.workerFile), nativeGroupExitGeneration: 99 });
    if (kind === 'intent') await write(f.workspaceFile, { ...w, reclamation: { ...w.reclamation, tree: '0'.repeat(40) } });
    if (kind === 'ref') await runGit(f.root, ['update-ref', '-d', w.taskRef]);
    if (kind === 'inode') await write(f.workspaceFile, { ...w, checkoutIdentity: { ...w.checkoutIdentity, ino: w.checkoutIdentity.ino + 1 } });
    if (kind === 'nested') await fs.mkdir(path.join(w.directory, 'foreign', '.git'), { recursive: true });
    expect(await f.manager.reclaim(a.taskId)).toBe(false);
    expect(await exists(w.directory)).toBe(true); expect(await read(f.artifactFile)).toEqual(a);
  });
  it('verifies a 2840-name immutable tree with 482 missing paths and four disposable extras', async () => {
    const bulk = path.join(f.workspace.directory, 'bulk'); await fs.mkdir(bulk);
    for (let i = 0; i < 2837; i++) await fs.writeFile(path.join(bulk, `file-${i}`), `synthetic ${i}\n`);
    const { a, w } = await partial();
    expect((await runGit(f.root, ['ls-tree', '-r', '-z', a.tree])).toString().split('\0').filter(Boolean)).toHaveLength(2840);
    for (let i = 0; i < 481; i++) await fs.unlink(path.join(bulk, `file-${i}`));
    for (let i = 0; i < 4; i++) await fs.writeFile(path.join(w.directory, `extra-${i}`), 'disposable');
    const manifest = await inspectPartialReclaim(w, a.tree, f.storage);
    expect(manifest.filter(entry => !entry.directory)).toHaveLength(2362);
    await fs.appendFile(path.join(bulk, 'file-500'), 'changed');
    await expect(inspectPartialReclaim(w, a.tree, f.storage)).rejects.toThrow('partial-recovery-unverified');
    expect(await exists(w.directory)).toBe(true);
  });
  it('verifies SHA-256 object-format blobs without assuming SHA-1 object lengths', async () => {
    const source = path.join(f.directory, 'sha256'); await fs.mkdir(source);
    await runGit(source, ['init', '--object-format=sha256', '-b', 'main']);
    await runGit(source, ['config', 'user.name', 'Test User']);
    await runGit(source, ['config', 'user.email', 'test@example.com']);
    await fs.writeFile(path.join(source, 'file'), 'immutable bytes'); await runGit(source, ['add', '.']);
    await runGit(source, ['commit', '-m', 'Synthetic SHA256 baseline']);
    const discovered = (await f.manager.discover(source))!;
    const w = await f.manager.prepare({ ...f.lane, id: randomUUID(), workingDirectory: source }, discovered, await f.manager.baseline(discovered), randomUUID());
    const gitdir = (await fs.readFile(path.join(w.directory, '.git'), 'utf8')).trim().slice(8);
    await fs.unlink(path.join(w.directory, '.git')); await fs.rm(gitdir, { recursive: true });
    const tree = await gitText(source, ['rev-parse', 'HEAD^{tree}']); expect(tree).toHaveLength(64);
    expect(await inspectPartialReclaim(w, tree, f.storage)).toHaveLength(1);
    await fs.appendFile(path.join(w.directory, 'file'), 'changed');
    await expect(inspectPartialReclaim(w, tree, f.storage)).rejects.toThrow();
  });
  it('settles an interrupted subset removal without requiring already removed files', async () => {
    const { a, w } = await partial(); const unlink = fs.unlink.bind(fs); let hit = false;
    const spy = vi.spyOn(fs, 'unlink').mockImplementation(async file => {
      if (!hit && String(file).startsWith(w.directory)) { hit = true; await unlink(file); throw new Error('Synthetic interrupted unlink'); }
      return unlink(file);
    });
    expect(await f.manager.reclaim(a.taskId)).toBe(false); spy.mockRestore();
    expect(await f.manager.reclaim(a.taskId)).toBe(true); expect(await exists(w.directory)).toBe(false);
  });
  it.each([undefined, 'missing-or-conflicting-identity'])('reclaims delivered retired identity-held lanes through actual manager admission (%s)', async code => {
    const artifact = await f.collect();
    const held = { ...await read(f.workerFile), nativeDeletion: { state: 'held', reason: NATIVE_IDENTITY_HOLD_REASON, ...(code ? { code } : {}) } };
    await write(f.workerFile, held); await f.owner.release();
    const coordinator = new DelegationManager(new DirectoryGuard([f.directory]), () => { throw new Error('No native executor during maintenance'); });
    try {
      expect(await coordinator.reconcileWorkspacePage()).toMatchObject({ removed: 1 });
      expect(await exists(f.workspace.directory)).toBe(false);
      expect(await read(f.workerFile)).toEqual(held);
      expect(await read(f.artifactFile)).toEqual(artifact);
      expect(await coordinator.reconcileWorkspacePage()).toMatchObject({ removed: 0 });
    } finally { await coordinator.destroy(); }
  });
  it('recovers atomic backup publication after an actual isolated child SIGKILL', async () => {
    const target = path.join(f.directory, 'crash-backup');
    const module = path.resolve(__dirname, '../../src/delegation/ExclusiveCleanupFile.ts');
    const program = `const fs=require('fs/promises');const original=fs.link.bind(fs);fs.link=async(...args)=>{await original(...args);process.kill(process.pid,'SIGKILL')};require(${JSON.stringify(module)}).writeExclusiveCleanupFile(${JSON.stringify(target)},Buffer.from('durable independent bytes')).catch(()=>process.exit(2));`;
    const child = spawn(process.execPath, ['--import', require.resolve('tsx'), '-e', program], {
      cwd: f.directory, env: { ...process.env, HOME: f.directory, USERPROFILE: f.directory }, stdio: 'ignore' });
    const [code, signal] = await once(child, 'exit'); expect(code).toBeNull(); expect(signal).toBe('SIGKILL');
    expect((await fs.lstat(target)).nlink).toBe(2);
    await writeExclusiveCleanupFile(target, Buffer.from('durable independent bytes'));
    expect((await fs.lstat(target)).nlink).toBe(1);
    expect((await readCleanupFile(target)).toString()).toBe('durable independent bytes');
    expect((await fs.readdir(f.directory)).filter(name => name.startsWith('crash-backup.preparing-'))).toEqual([]);
  });
  it('refuses a FIFO substituted between lstat and open without blocking', async () => {
    const file = path.join(f.directory, 'racing-evidence'); await fs.writeFile(file, 'original');
    const open = fs.open.bind(fs); let changed = false;
    const spy = vi.spyOn(fs, 'open').mockImplementation(async (name, flags, mode) => {
      if (name === file && !changed) {
        changed = true; await fs.unlink(file); execFileSync('mkfifo', [file]);
      }
      return open(name, flags, mode);
    });
    await expect(readCleanupFile(file)).rejects.toThrow('Cleanup evidence changed'); spy.mockRestore();
    expect(changed).toBe(true); expect((await fs.lstat(file)).isFIFO()).toBe(true);
  });
  it('writes independent backups without overwriting conflicting bytes', async () => {
    const file = path.join(f.directory, 'backup'), original = path.join(f.directory, 'original');
    await fs.writeFile(original, 'preserved'); await writeExclusiveCleanupFile(file, Buffer.from('preserved'));
    expect((await fs.lstat(file)).nlink).toBe(1); expect((await fs.lstat(file)).ino).not.toBe((await fs.lstat(original)).ino);
    await fs.writeFile(original, 'changed'); expect((await readCleanupFile(file)).toString()).toBe('preserved');
    await expect(writeExclusiveCleanupFile(file, Buffer.from('foreign'))).rejects.toThrow();
    await writeExclusiveCleanupFile(file, Buffer.from('preserved'));
  });
});

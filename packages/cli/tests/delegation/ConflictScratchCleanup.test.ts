import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import { cleanupFixture, read, write, exists } from './cleanupFixture';
import { SCRATCH_LIMITS } from '../../src/delegation/ConflictScratchInspection';
import { runGit, gitText } from '../../src/delegation/GitCheckpoint';
import { cleanupDigest } from '../../src/delegation/ExclusiveCleanupFile';

describe.skipIf(process.platform !== 'linux')('production failed-integration cleanup', { timeout: 60_000 }, () => {
  let f: Awaited<ReturnType<typeof cleanupFixture>>;
  beforeEach(async () => { f = await cleanupFixture(); });
  afterEach(async () => { await f.close(); });
  const evidence = (id: string) => path.join(f.storage, 'failed-integrations', id);
  const receipt = (id: string) => path.join(f.storage, 'scratch', id + '.json');
  const current = async (id: string) => {
    let file = path.join(evidence(id), 'intent.json');
    for (let i = 0; i < 8; i++) {
      const bytes = await fs.readFile(file), link = path.join(evidence(id), `next-${cleanupDigest(bytes)}.json`);
      if (!await exists(link)) return { file, intent: JSON.parse(bytes.toString()) };
      file = path.join(evidence(id), (await read(link)).file);
    }
    throw new Error('Exceeded test revision budget');
  };
  it.each(['content', 'binary', 'rename', 'delete'])('cleans new %s conflicts under actual integrate and keeps original output', async kind => {
    const head = await gitText(f.root, ['rev-parse', 'HEAD']), index = await fs.readFile(path.join(f.root, '.git', 'index'));
    const r = await f.conflict(kind);
    expect(r.state).toBe('reclaimed'); expect(await exists(r.directory)).toBe(false);
    const { intent } = await current(r.id);
    expect(intent.retention).toBe('derived-merge-failure');
    expect((await read(path.join(evidence(r.id), 'removed.json'))).state).toBe('removed');
    expect((await read(f.artifactFile)).disposition).toBe('pending');
    expect(await gitText(f.root, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await fs.readFile(path.join(f.root, '.git', 'index'))).toEqual(index);
  });
  it.each(['original', 'modified', 'staged', 'link', 'private', 'missing', 'untracked'])(
    'checks the original Git template before retrying an old conflict (%s)', async variant => {
      await f.close();
      f = await cleanupFixture(true);
      const r = await f.conflict('content', true);
      const template = path.join(r.directory, '.env.example');
      if (variant === 'modified' || variant === 'staged') await fs.appendFile(template, 'USER_EDIT=example\n');
      if (variant === 'staged') await runGit(r.directory, ['add', '--force', '.env.example']);
      if (variant === 'link' || variant === 'missing') await fs.unlink(template);
      if (variant === 'link') await fs.symlink('source.txt', template);
      if (variant === 'private') await fs.writeFile(path.join(r.directory, '.env'), 'SYNTHETIC=example\n');
      if (variant === 'untracked') {
        await fs.mkdir(path.join(r.directory, 'extra'));
        await fs.copyFile(template, path.join(r.directory, 'extra', '.env.example'));
      }
      const result = await f.manager.maintainIntegrationScratch(() => true);
      if (variant === 'original') {
        expect(result.removed).toBe(1);
        expect(await exists(r.directory)).toBe(false);
        const { intent } = await current(r.id);
        expect(intent.retention).toBe('unclassified-external-window');
        const saved = intent.files.find((entry: any) => entry.name === '.env.example');
        expect(saved).toBeDefined();
        expect(saved.capture).toBeUndefined();
      } else {
        expect(result.held).toBe(1);
        expect(await exists(r.directory)).toBe(true);
        expect(await exists(evidence(r.id))).toBe(false);
      }
      expect((await read(f.artifactFile)).disposition).toBe('pending');
    });
  it('does not compact-copy a large unchanged file already durable in the worker tree', async () => {
    const file = await fs.open(path.join(f.workspace.directory, 'large.bin'), 'w');
    try { await file.truncate(17 * 1024 * 1024); } finally { await file.close(); }
    const r = await f.conflict(); expect(r.state).toBe('reclaimed');
    const { intent } = await current(r.id);
    expect(intent.files.find((entry: any) => entry.name === 'large.bin')).toMatchObject({ bytes: 17 * 1024 * 1024 });
    expect(intent.files.find((entry: any) => entry.name === 'large.bin').capture).toBeUndefined();
  });
  it('removes a durable internal symlink node without touching its source referent', async () => {
    await fs.symlink('source.txt', path.join(f.workspace.directory, 'durable-link'));
    const r = await f.conflict(); expect(r.state).toBe('reclaimed');
    const { intent } = await current(r.id);
    expect(intent.files.find((entry: any) => entry.name === 'durable-link')).toMatchObject({ link: true, mode: '120000' });
    expect(await fs.readFile(path.join(f.root, 'source.txt'), 'utf8')).toBe('coordinator edit\n');
  });
  it.each(['hardlink', 'external-symlink', 'nested-repository', 'sensitive-file', 'branch', 'head', 'merge', 'missing-export'])(
    'preserves an unsafe or changed %s scratch before writing evidence', async kind => {
      const r = await f.conflict('content', true), file = path.join(r.directory, 'source.txt');
      if (kind === 'hardlink') { await fs.unlink(file); await fs.link(path.join(f.root, 'source.txt'), file); }
      if (kind === 'external-symlink') await fs.symlink(path.join(f.root, 'source.txt'), path.join(r.directory, 'foreign-link'));
      if (kind === 'nested-repository') await fs.mkdir(path.join(r.directory, 'nested', '.git'));
      if (kind === 'sensitive-file') await fs.writeFile(path.join(r.directory, '.env'), 'SYNTHETIC_FIXTURE=value');
      if (kind === 'branch') await runGit(r.directory, ['symbolic-ref', 'HEAD', 'refs/heads/synthetic-active-resolution']);
      const artifact = await read(f.artifactFile);
      if (kind === 'head') await runGit(r.directory, ['update-ref', '--no-deref', 'HEAD', artifact.output]);
      if (kind === 'merge') {
        // MERGE_HEAD is a pseudoref; recent Git versions reject update-ref for it.
        const mergeHead = await gitText(r.directory, ['rev-parse', '--git-path', 'MERGE_HEAD']);
        await fs.writeFile(path.resolve(r.directory, mergeHead), artifact.input.commit + '\n');
        expect(await gitText(r.directory, ['rev-parse', 'MERGE_HEAD'])).toBe(artifact.input.commit);
      }
      if (kind === 'missing-export') await write(f.artifactFile, { ...artifact, exports: [{ path: 'report.txt', sha256: 'a'.repeat(64), bytes: 1 }] });
      await expect(f.cleanup().close(r.id, r.source)).rejects.toThrow();
      expect(await exists(r.directory)).toBe(true); expect(await exists(evidence(r.id))).toBe(false);
      expect(await fs.readFile(path.join(f.root, 'source.txt'), 'utf8')).toBe('coordinator edit\n');
    });
  it('pending retry uses fresh scratch; retained and applied Apply semantics remain unchanged', async () => {
    const r = await f.conflict(); expect(r.state).toBe('reclaimed');
    await fs.writeFile(path.join(f.root, 'source.txt'), 'first\nsecond\nthird\n');
    const v: any = await f.manager.integrate(f.integrationOwner, f.workspace.taskId, 'inspect', undefined);
    expect(await f.manager.integrate(f.integrationOwner, f.workspace.taskId, 'apply', v.revision)).toMatchObject({ applied: true });
    const count = (await f.manager.enumerateIntegrationScratch()).items.length;
    const fresh: any = await f.manager.integrate(f.integrationOwner, f.workspace.taskId, 'inspect', undefined);
    expect(await f.manager.integrate(f.integrationOwner, f.workspace.taskId, 'apply', fresh.revision)).toMatchObject({ disposition: 'applied' });
    expect((await f.manager.enumerateIntegrationScratch()).items).toHaveLength(count);
    const artifact = await read(f.artifactFile); artifact.disposition = 'retained'; delete artifact.deliveredAtHead; delete artifact.integratedTree;
    await write(f.artifactFile, artifact);
    const retained: any = await f.manager.integrate(f.integrationOwner, f.workspace.taskId, 'inspect', undefined);
    await f.manager.integrate(f.integrationOwner, f.workspace.taskId, 'apply', retained.revision);
    expect((await f.manager.enumerateIntegrationScratch()).items).toHaveLength(count);
  });
  it('captures independent historical bytes and restores the index/working delta without retaining a clone', async () => {
    const r = await f.conflict('content', true);
    const before = await fs.readFile(path.join(r.directory, 'source.txt'));
    await fs.writeFile(path.join(r.directory, 'independent.txt'), 'independent bytes');
    const artifact = await read(f.artifactFile); artifact.disposition = 'retained'; await write(f.artifactFile, artifact);
    await f.owner.withRepository(r.source.commonDirectory, () => f.cleanup().close(r.id, r.source));
    expect(await exists(r.directory)).toBe(false);
    const { intent } = await current(r.id); expect(intent.retention).toBe('unclassified-external-window');
    for (const [name, bytes] of [['source.txt', before], ['independent.txt', Buffer.from('independent bytes')]] as const) {
      const entry = intent.files.find((entry: any) => entry.name === name);
      expect(await fs.readFile(path.join(evidence(r.id), entry.capture))).toEqual(bytes);
    }
    const restored = path.join(f.directory, 'restored');
    await runGit(f.root, ['worktree', 'add', '--no-checkout', '--detach', restored, intent.head]);
    await runGit(restored, ['read-tree', '--empty']);
    const index = intent.indexEntries.map((entry: any) => `${entry.mode} ${entry.oid} ${entry.stage}\t${entry.name}\n`).join('');
    for (const entry of intent.indexEntries) if (entry.capture) expect(await gitText(f.root, ['hash-object', '-w', '--stdin'],
      await fs.readFile(path.join(evidence(r.id), entry.capture)))).toBe(entry.oid);
    await runGit(restored, ['update-index', '--index-info'], index);
    expect((await runGit(restored, ['ls-files', '--stage', '-z'])).toString().split('\0').filter(Boolean).sort())
      .toEqual(intent.indexEntries.map((entry: any) => `${entry.mode} ${entry.oid} ${entry.stage}\t${entry.name}`).sort());
    for (const entry of intent.files) {
      const file = path.join(restored, entry.name);
      if (entry.directory) { await fs.mkdir(file, { recursive: true }); continue; }
      await fs.mkdir(path.dirname(file), { recursive: true });
      const bytes = entry.capture ? await fs.readFile(path.join(evidence(r.id), entry.capture))
        : await runGit(f.root, ['cat-file', 'blob', entry.oid]);
      expect(cleanupDigest(bytes)).toBe(entry.sha256);
      if (entry.link) await fs.symlink(bytes.toString(), file);
      else { await fs.writeFile(file, bytes); await fs.chmod(file, entry.mode === '100755' ? 0o755 : 0o644); }
      expect(entry.link ? Buffer.from(await fs.readlink(file)) : await fs.readFile(file)).toEqual(bytes);
    }
    expect(await fs.readFile(path.join(restored, 'independent.txt'), 'utf8')).toBe('independent bytes');
    await runGit(f.root, ['worktree', 'remove', '--force', restored]);
    expect(await read(f.artifactFile)).toEqual(artifact);
    expect(await f.cleanup().gc(r.id, r.source)).toBe(false);
  });
  it.each(['pending', 'retained', 'applied'].flatMap(disposition => ['content', 'binary', 'rename', 'delete'].map(kind => ({ disposition, kind }))))(
    'reclaims exposed $kind scratch associated with $disposition output while keeping H2 evidence', async ({ disposition, kind }) => {
      const r = await f.conflict(kind, true);
      const artifact = { ...await read(f.artifactFile), disposition }; await write(f.artifactFile, artifact);
      const sourceIndex = await fs.readFile(path.join(f.root, '.git', 'index'));
      expect(await f.manager.maintainIntegrationScratch(() => true)).toMatchObject({ removed: 1 });
      expect(await exists(r.directory)).toBe(false);
      expect((await current(r.id)).intent.retention).toBe('unclassified-external-window');
      expect(await read(f.artifactFile)).toEqual(artifact);
      expect(await fs.readFile(path.join(f.root, '.git', 'index'))).toEqual(sourceIndex);
      expect(await f.cleanup().gc(r.id, r.source)).toBe(false);
    });
  it.each(['globalBytes', 'repositoryBytes', 'attemptBytes', 'fileBytes', 'globalAttempts', 'repositoryAttempts'])('rejects %s quota before writing or pinning', async limit => {
    const r = await f.conflict('content', true), limits = { ...SCRATCH_LIMITS, [limit]: 0 };
    await expect(f.cleanup(limits).close(r.id, r.source)).rejects.toThrow();
    expect(await exists(evidence(r.id))).toBe(false);
    expect(await gitText(f.root, ['for-each-ref', '--format=%(refname)', `refs/remote-cli/failed-integrations/${r.id}`])).toBe('');
    expect(await exists(r.directory)).toBe(true);
  });
  it.each(['intent', 'pending', 'remove', 'removed', 'record'])('resumes an interruption at %s without losing original output', async point => {
    const r = await f.conflict('content', true); let hit = false;
    const unlink = fs.unlink.bind(fs), link = fs.link.bind(fs), recordWrite = write;
    if (point === 'intent' || point === 'removed') vi.spyOn(fs, 'link').mockImplementation(async (source, target) => {
      await link(source, target);
      if (!hit && String(target).endsWith(point === 'intent' ? 'intent.json' : 'removed.json')) { hit = true; throw new Error('Synthetic interruption after publish'); }
    });
    if (point === 'remove') vi.spyOn(fs, 'unlink').mockImplementation(async file => { if (!hit && String(file).endsWith('unused')) hit = true; return unlink(file); });
    const cleanup = f.cleanup(SCRATCH_LIMITS, { write: async next => {
      if (!hit && (point === 'pending' || point === 'remove') && next.state === 'cleanup-pending') {
        hit = true;
        await recordWrite(receipt(r.id), next);
        if (point === 'remove') {
          const gitdir = (await fs.readFile(path.join(r.directory, '.git'), 'utf8')).trim().slice(8);
          await fs.unlink(path.join(r.directory, '.git')); await fs.rm(gitdir, { recursive: true });
          await fs.unlink(path.join(r.directory, 'source.txt'));
        }
        throw new Error('Synthetic interruption');
      }
      if (!hit && point === 'record' && next.state === 'reclaimed') { hit = true; throw new Error('Synthetic receipt interruption'); }
    } });
    await expect(cleanup.close(r.id, r.source)).rejects.toThrow(); expect(hit).toBe(true); vi.restoreAllMocks();
    await f.cleanup().close(r.id, r.source);
    expect(await exists(r.directory)).toBe(false); expect((await read(receipt(r.id))).state).toBe('reclaimed');
    expect(await exists(f.artifactFile)).toBe(true);
    await f.cleanup().close(r.id, r.source);
  });
  it.each(['removed-hash', 'payload', 'binding', 'recovery', 'ref'])('refuses tampered %s evidence', async kind => {
    const r = await f.conflict(); const { intent } = await current(r.id);
    if (kind === 'removed-hash') await write(path.join(evidence(r.id), 'removed.json'), { intentHash: '0'.repeat(64) });
    if (kind === 'payload') await fs.writeFile(path.join(evidence(r.id), Object.keys(intent.blobs)[0]), 'foreign');
    if (kind === 'binding') await write(receipt(r.id), { ...r, source: { ...r.source, commonDirectory: f.directory } });
    if (kind === 'recovery') await write(f.artifactFile, { ...await read(f.artifactFile), recovery: { beforeRef: 'synthetic', targetRef: 'synthetic' } });
    if (kind === 'ref') await runGit(f.root, ['update-ref', `refs/remote-cli/failed-integrations/${r.id}/base`, intent.merge]);
    await expect(f.cleanup().close(r.id, r.source)).rejects.toThrow();
  });
  it('GC removes only H1 evidence and expected refs after authentic completion', async () => {
    const r = await f.conflict();
    const artifact = await read(f.artifactFile); artifact.disposition = 'applied'; await write(f.artifactFile, artifact);
    expect(await f.cleanup().gc(r.id, r.source)).toBe(true);
    expect(await exists(evidence(r.id))).toBe(false);
    expect((await read(receipt(r.id))).archiveState).toBe('gc-reclaimed');
    expect(await gitText(f.root, ['for-each-ref', '--format=%(refname)', `refs/remote-cli/failed-integrations/${r.id}`])).toBe('');
    expect(await exists(f.artifactFile)).toBe(true);
  });
  it('resumes GC after a payload unlink and preserves externally changed refs', async () => {
    const r = await f.conflict(); const artifact = await read(f.artifactFile); artifact.disposition = 'applied'; await write(f.artifactFile, artifact);
    const unlink = fs.unlink.bind(fs); let hit = false;
    const spy = vi.spyOn(fs, 'unlink').mockImplementation(async file => {
      if (!hit && String(file).startsWith(evidence(r.id))) { hit = true; await unlink(file); throw new Error('Synthetic GC interruption'); }
      return unlink(file);
    });
    await expect(f.cleanup().gc(r.id, r.source)).rejects.toThrow(); expect(hit).toBe(true); spy.mockRestore();
    expect(await f.cleanup().gc(r.id, r.source)).toBe(true);
    expect(await exists(evidence(r.id))).toBe(false);
  });
  it.each(['ref', 'gc-receipt', 'record-binding'])('refuses changed %s after interrupted GC without further loss', async kind => {
    const r = await f.conflict(); const { intent } = await current(r.id);
    await write(f.artifactFile, { ...await read(f.artifactFile), disposition: 'applied' });
    const unlink = fs.unlink.bind(fs); let hit = false;
    const spy = vi.spyOn(fs, 'unlink').mockImplementation(async file => {
      if (!hit && String(file).startsWith(evidence(r.id))) { hit = true; throw new Error('Synthetic GC interruption before unlink'); }
      return unlink(file);
    });
    await expect(f.cleanup().gc(r.id, r.source)).rejects.toThrow(); spy.mockRestore(); expect(hit).toBe(true);
    if (kind === 'ref') await runGit(f.root, ['update-ref', `refs/remote-cli/failed-integrations/${r.id}/base`, intent.merge]);
    if (kind === 'gc-receipt') {
      const file = path.join(f.storage, 'failed-integration-gc', r.id + '.json');
      await write(file, { ...await read(file), removedHash: '0'.repeat(64) });
    }
    if (kind === 'record-binding') await write(receipt(r.id), { ...await read(receipt(r.id)), archiveGcHash: '0'.repeat(64) });
    const names = await fs.readdir(evidence(r.id));
    await expect(f.cleanup().gc(r.id, r.source)).rejects.toThrow();
    expect(await fs.readdir(evidence(r.id))).toEqual(names); expect(await exists(f.artifactFile)).toBe(true);
  });
  it('refuses a change between capture snapshots before any archive write', async () => {
    const r = await f.conflict('content', true); let calls = 0;
    const cleanup = f.cleanup(SCRATCH_LIMITS, { active: async () => {
      if (++calls === 2) await fs.appendFile(path.join(r.directory, 'source.txt'), 'independent concurrent edit');
    } });
    await expect(cleanup.close(r.id, r.source)).rejects.toThrow('scratch-snapshot-changed');
    expect(await exists(evidence(r.id))).toBe(false); expect(await exists(r.directory)).toBe(true);
  });
  it('preserves scratch when its receipt becomes active again during capture', async () => {
    const r = await f.conflict('content', true); let calls = 0;
    await expect(f.cleanup(SCRATCH_LIMITS, { active: async () => {
      if (++calls === 2) await write(receipt(r.id), { ...r, state: 'present' });
    } }).close(r.id, r.source)).rejects.toThrow('scratch-binding-changed');
    expect(await exists(r.directory)).toBe(true);
    expect((await read(receipt(r.id))).state).toBe('present');
    expect(await exists(path.join(evidence(r.id), 'removed.json'))).toBe(false);
  });
  it('the production sweep refuses pending native deletion and resumes after it settles', async () => {
    const r = await f.conflict('content', true);
    const lane = await read(f.workerFile); await write(f.workerFile, { ...lane, nativeDeletion: { state: 'pending', reason: 'Synthetic pending' } });
    expect(await f.manager.maintainIntegrationScratch(() => true)).toMatchObject({ removed: 0, held: 1 });
    expect(await exists(r.directory)).toBe(true); expect(await exists(evidence(r.id))).toBe(false);
    await write(f.workerFile, { ...lane, nativeDeletion: { state: 'deleted', reason: 'Synthetic completed' } });
    await f.manager.clearMaintenanceRetry(r.id);
    expect(await f.manager.maintainIntegrationScratch(() => true)).toMatchObject({ removed: 1 });
    expect(await exists(r.directory)).toBe(false);
  });
  it('bounds renewal before writes and never upgrades interrupted archives to H1', async () => {
    const r = await f.conflict('content', true); let fail = true;
    const stop = f.cleanup({ ...SCRATCH_LIMITS, revisions: 1 }, { write: async record => {
      if (fail && record.state === 'cleanup-pending') { fail = false; throw new Error('Synthetic interruption'); }
    } });
    await expect(stop.close(r.id, r.source)).rejects.toThrow();
    const before = await fs.readdir(evidence(r.id));
    await fs.writeFile(path.join(r.directory, 'independent-edit'), 'New evidence requires a revision');
    await expect(stop.close(r.id, r.source)).rejects.toThrow();
    expect(await fs.readdir(evidence(r.id))).toEqual(before);
    await f.cleanup().close(r.id, r.source);
    expect((await current(r.id)).intent.retention).toBe('unclassified-external-window');
  });
});

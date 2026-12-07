import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createHash } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stageWorkspaceExports, settleWorkspaceExports } from '../../src/delegation/WorkspaceExportTransaction';
import { exportWorkspaceFiles } from '../../src/delegation/WorkspaceDisposal';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
describe('owned export transaction', () => {
  let root: string, directory: string;
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'export-transaction-')));
    directory = path.join(root, 'exports'); await fs.mkdir(directory);
  });
  afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });
  const stage = () => stageWorkspaceExports(directory, new Map([[hash('first'), Buffer.from('first')], [hash('second'), Buffer.from('second')]]));

  it.each(['empty', 'partial', 'sync'] as const)('never publishes a receipt after a %s prepublication crash', async phase => {
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith('.tmp')) {
        const write = handle.writeFile.bind(handle);
        vi.spyOn(handle, 'writeFile').mockImplementation(async (...values) => {
          await expect(fs.lstat(path.join(directory, '.capture.json'))).rejects.toMatchObject({ code: 'ENOENT' });
          if (phase === 'partial') await write('{');
          if (phase !== 'sync') throw new Error('Synthetic crash before receipt publication');
          return write(...values);
        });
        if (phase === 'sync') vi.spyOn(handle, 'sync').mockRejectedValue(new Error('Synthetic crash before receipt publication'));
      }
      return handle;
    });
    await expect(stage()).rejects.toThrow('Synthetic crash before receipt publication');
    expect(await fs.readdir(directory)).toEqual([]);
    await settleWorkspaceExports(directory, false);
  });

  it('publishes only complete synced receipt bytes and leaves an existing receipt byte-identical', async () => {
    const link = fs.link.bind(fs); let receipts = 0;
    vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      if (to === path.join(directory, '.capture.json')) {
        const intent = JSON.parse(await fs.readFile(from, 'utf8'));
        expect(intent.names).toEqual([hash('first'), hash('second')]); receipts++;
      }
      return link(from, to);
    });
    await stage(); const before = await fs.readFile(path.join(directory, '.capture.json'));
    await expect(stage()).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await fs.readFile(path.join(directory, '.capture.json'))).toEqual(before);
    expect(receipts).toBe(2);
    await settleWorkspaceExports(directory, false);
  });

  it.each([false, true])('replays a durable staged transaction (retain=%s)', async retain => {
    await stage();
    expect(await fs.readFile(path.join(directory, hash('first')), 'utf8')).toBe('first');
    await settleWorkspaceExports(directory, retain);
    await settleWorkspaceExports(directory, retain);
    if (retain) expect((await fs.readdir(directory)).sort()).toEqual([hash('first'), hash('second')].sort());
    else await expect(fs.lstat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves preexisting exports, external hardlink peers and replaced published names on rollback', async () => {
    const peer = path.join(root, 'peer'); await fs.writeFile(peer, 'first');
    await fs.link(peer, path.join(directory, hash('first')));
    await stage();
    await fs.unlink(path.join(directory, hash('second')));
    await fs.writeFile(path.join(directory, hash('second')), 'replacement');
    await settleWorkspaceExports(directory, false);
    expect(await fs.readFile(peer, 'utf8')).toBe('first');
    expect(await fs.readFile(path.join(directory, hash('first')), 'utf8')).toBe('first');
    expect(await fs.readFile(path.join(directory, hash('second')), 'utf8')).toBe('replacement');
  });

  it('rolls back partial publication after an I/O failure and can resume interrupted rollback', async () => {
    const link = fs.link.bind(fs); let links = 0;
    vi.spyOn(fs, 'link').mockImplementation(async (...args) => { if (++links === 3) throw new Error('Synthetic publish failure'); return link(...args); });
    await expect(stage()).rejects.toThrow('Synthetic publish failure');
    vi.mocked(fs.link).mockRestore();
    const unlink = fs.unlink.bind(fs); let removals = 0;
    vi.spyOn(fs, 'unlink').mockImplementation(async file => { if (++removals === 2) throw new Error('Synthetic interrupted rollback'); return unlink(file); });
    await expect(settleWorkspaceExports(directory, false)).rejects.toThrow('Synthetic interrupted rollback');
    vi.mocked(fs.unlink).mockRestore();
    await settleWorkspaceExports(directory, false);
    await expect(fs.lstat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('validates all required inputs before publishing any output', async () => {
    const checkout = path.join(root, 'checkout'); await fs.mkdir(checkout);
    await fs.writeFile(path.join(checkout, 'first.txt'), 'first');
    await expect(exportWorkspaceFiles(checkout, directory, ['first.txt', 'missing.txt'])).rejects.toThrow();
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it('rolls back a failed exporter without removing previously delivered bytes', async () => {
    const checkout = path.join(root, 'checkout'); await fs.mkdir(checkout);
    await fs.writeFile(path.join(checkout, 'first.txt'), 'first');
    await fs.writeFile(path.join(checkout, 'second.txt'), 'second');
    await fs.writeFile(path.join(directory, hash('first')), 'first');
    vi.spyOn(fs, 'link').mockRejectedValue(new Error('Synthetic link error'));
    await expect(exportWorkspaceFiles(checkout, directory, ['first.txt', 'second.txt'])).rejects.toThrow('Synthetic link error');
    expect(await fs.readdir(directory)).toEqual([hash('first')]);
  });

  it.each(['version', 'names', 'root', 'stage'])('holds a corrupt %s receipt without touching published files', async field => {
    await stage();
    const file = path.join(directory, '.capture.json');
    const intent = JSON.parse(await fs.readFile(file, 'utf8'));
    intent[field] = field === 'names' ? ['../outside'] : 'invalid';
    await fs.writeFile(file, JSON.stringify(intent));
    await expect(settleWorkspaceExports(directory, false)).rejects.toThrow();
    expect(await fs.readFile(path.join(directory, hash('first')), 'utf8')).toBe('first');
  });

  it('refuses a replaced staging directory and does not follow its symlink', async context => {
    await stage();
    const intent = JSON.parse(await fs.readFile(path.join(directory, '.capture.json'), 'utf8'));
    const staging = path.join(directory, intent.stage), original = path.join(root, 'original');
    await fs.rename(staging, original);
    try { await fs.symlink(original, staging, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) { context.skip(); return; } throw error; }
    await expect(settleWorkspaceExports(directory, false)).rejects.toThrow('identity is unsafe');
    expect(await fs.readFile(path.join(original, hash('first')), 'utf8')).toBe('first');
  });

  it('does not leave an additional stage on duplicate admission or accept invalid hashes', async () => {
    await expect(stageWorkspaceExports(directory, new Map([['invalid', Buffer.from('x')]]))).rejects.toThrow('Invalid export transaction');
    expect(await fs.readdir(directory)).toEqual([]);
    await stage(); const before = await fs.readdir(directory);
    await expect(stage()).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await fs.readdir(directory)).toEqual(before);
  });

  it('resumes final receipt removal after all staging files have been removed', async () => {
    await stage();
    const unlink = fs.unlink.bind(fs);
    vi.spyOn(fs, 'unlink').mockImplementation(async file => {
      if (file === path.join(directory, '.capture.json')) throw new Error('Synthetic receipt failure'); return unlink(file);
    });
    await expect(settleWorkspaceExports(directory, true)).rejects.toThrow('Synthetic receipt failure');
    vi.mocked(fs.unlink).mockRestore();
    await settleWorkspaceExports(directory, true);
    expect((await fs.readdir(directory)).sort()).toEqual([hash('first'), hash('second')].sort());
  });
});

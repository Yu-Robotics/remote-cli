import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile, execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { AgyExecutor } from '../../src/executor/AgyExecutor';
import { kernelGate } from '../../src/delegation/OwnershipRuntime';
import type { DirectoryGuard } from '../../src/security/DirectoryGuard';

const fixture = vi.hoisted(() => ({ home: '' }));
const unifiedToken = 'antigravity-oauth-token-unified';
const unifiedMarker = 'antigravity-oauth-token-unified-session';
vi.mock('child_process', async importOriginal => ({
  ...await importOriginal<typeof import('child_process')>(), execFile: vi.fn(), execFileSync: vi.fn(),
}));
vi.mock('os', async importOriginal => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => fixture.home, default: { ...actual, homedir: () => fixture.home } };
});

describe('AGY per-thread native authentication', () => {
  let root: string;
  let masterCli: string;
  let masterToken: string;
  let executor: AgyExecutor;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-home-auth-')));
    fixture.home = path.join(root, 'user');
    masterCli = path.join(fixture.home, '.gemini', 'antigravity-cli');
    masterToken = path.join(masterCli, 'antigravity-oauth-token');
    fs.mkdirSync(masterCli, { recursive: true });
    executor = new AgyExecutor({} as DirectoryGuard, { threadId: 'synthetic-thread' });
  });

  afterEach(async () => {
    await executor.destroy();
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function requireFileSymlinks(skip: () => void): boolean {
    const source = path.join(root, 'symlink-source');
    const target = path.join(root, 'symlink-probe');
    fs.writeFileSync(source, 'synthetic fixture');
    try {
      fs.symlinkSync(source, target, 'file');
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
        skip(); // Windows file symlinks require Developer Mode or suitable privileges.
        return false;
      }
      throw error;
    }
  }

  function threadCli(): string {
    const env = (executor as unknown as { buildEnv(): NodeJS.ProcessEnv }).buildEnv();
    expect(env.HOME).toBe(path.join(fixture.home, '.remote-cli', 'agy-homes', 'synthetic-thread'));
    return path.join(env.HOME!, '.gemini', 'antigravity-cli');
  }

  for (const state of ['missing', 'local']) {
    it(`queries the original thread with its ${state} token entry`, async context => {
      if (!requireFileSymlinks(() => context.skip())) return;
      const home = path.join(fixture.home, '.remote-cli', 'agy-homes', 'original-thread');
      const cli = path.join(home, '.gemini', 'antigravity-cli');
      fs.mkdirSync(cli, { recursive: true });
      const token = path.join(cli, 'antigravity-oauth-token');
      fs.writeFileSync(masterToken, 'synthetic shared credential');
      if (state === 'local') fs.writeFileSync(token, 'synthetic local credential');
      const journal = path.join(home, '.remote-cli-agy-hooks.owner.json');
      fs.writeFileSync(journal, 'synthetic journal');
      fs.mkdirSync(path.join(fixture.home, '.gemini', 'config'));
      fs.writeFileSync(path.join(masterCli, 'settings.json'), '{}');

      executor = new AgyExecutor({} as DirectoryGuard, { threadId: 'preview', delegationWorker: true, forceFileTokenStorage: true });
      vi.mocked(execFile).mockImplementation(((_command: string, args: string[], options: any, callback: any) => {
        expect(args).toEqual(['models']);
        expect(options.env.HOME).toBe(home);
        expect(options.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('true');
        expect(fs.realpathSync(token)).toBe(state === 'local' ? token : masterToken);
        callback(null, 'synthetic-model\tSynthetic Model\n');
      }) as any);
      expect((await executor.listModels({ threadId: 'original-thread' }))[0].id).toBe('synthetic-model');
      expect(fs.readFileSync(journal, 'utf8')).toBe('synthetic journal');
      expect(fs.existsSync(path.join(home, '.gemini', 'config'))).toBe(false);
      expect(fs.existsSync(path.join(cli, 'settings.json'))).toBe(false);
      expect(fs.existsSync(path.join(path.dirname(home), 'preview'))).toBe(false);
    });
  }

  it('refuses to create a token link in a redirected catalog directory', async context => {
    if (!requireFileSymlinks(() => context.skip())) return;
    fs.writeFileSync(masterToken, 'synthetic shared credential');
    const gemini = path.join(fixture.home, '.remote-cli', 'agy-homes', 'synthetic-thread', '.gemini');
    fs.mkdirSync(gemini, { recursive: true });
    const redirect = path.join(root, 'other-directory');
    fs.mkdirSync(redirect);
    fs.symlinkSync(redirect, path.join(gemini, 'antigravity-cli'), 'junction');
    await expect(executor.listModels()).rejects.toThrow('redirected thread HOME');
    expect(fs.readdirSync(redirect)).toEqual([]);
  });

  it('repairs the relocated native login link during a catalog query after a competing repair releases it', async context => {
    if (!requireFileSymlinks(() => context.skip())) return;
    const dir = threadCli();
    const link = path.join(dir, 'antigravity-oauth-token');
    const oldToken = path.join(root, 'previous-home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    fs.symlinkSync(oldToken, link, 'file');
    const originalTarget = fs.readlinkSync(link);
    fs.writeFileSync(masterToken, 'synthetic shared credential');
    const home = path.dirname(path.dirname(dir));
    const gate = kernelGate(path.join(home, '.remote-cli-agy-file-login.gate'))!;
    try {
      await expect(executor.listModels()).rejects.toThrow('being restored');
      expect(fs.readlinkSync(link)).toBe(originalTarget);
    } finally { gate.close(); }
    vi.mocked(execFile).mockImplementation(((_command: string, _args: string[], _options: any, callback: any) => {
      expect(fs.realpathSync(link)).toBe(masterToken);
      callback(null, 'synthetic-model\tSynthetic Model\n');
    }) as any);
    expect((await executor.listModels())[0].id).toBe('synthetic-model');
    expect(threadCli()).toBe(dir);
    expect(fs.readdirSync(dir).filter(name => name.startsWith('.remote-cli-login-'))).toEqual([]);
  });

  it('preserves an unrecognized dangling link in the thread profile', async context => {
    if (!requireFileSymlinks(() => context.skip())) return;
    const link = path.join(threadCli(), 'antigravity-oauth-token');
    const unrelated = path.join(root, 'custom-login');
    fs.symlinkSync(unrelated, link, 'file');
    const originalTarget = fs.readlinkSync(link);
    fs.writeFileSync(masterToken, 'synthetic shared credential');
    await expect(executor.listModels()).rejects.toThrow('original file store');
    expect(fs.readlinkSync(link)).toBe(originalTarget);
  });

  it('leaves the relocated link alone when the shared credential points outside the account store', async context => {
    if (!requireFileSymlinks(() => context.skip())) return;
    const link = path.join(threadCli(), 'antigravity-oauth-token');
    const previous = path.join(root, 'old', '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    fs.symlinkSync(previous, link, 'file');
    const originalTarget = fs.readlinkSync(link);
    const otherFile = path.join(root, 'other-file');
    fs.writeFileSync(otherFile, 'synthetic content');
    fs.symlinkSync(otherFile, masterToken, 'file');
    await expect(executor.listModels()).rejects.toThrow('original file store');
    expect(fs.readlinkSync(link)).toBe(originalTarget);
  });

  it('exposes the native login file without sharing conversation data', context => {
    if (!requireFileSymlinks(() => context.skip())) return;
    fs.writeFileSync(masterToken, 'synthetic shared credential');
    for (const name of ['brain', 'conversations']) {
      fs.mkdirSync(path.join(masterCli, name));
      fs.writeFileSync(path.join(masterCli, name, 'other-session'), 'synthetic private data');
    }
    expect(fs.existsSync(path.join(fixture.home, '.gemini', 'oauth_creds.json'))).toBe(false);
    expect(fs.existsSync(path.join(fixture.home, '.gemini', 'google_accounts.json'))).toBe(false);

    const cli = threadCli();
    const token = path.join(cli, 'antigravity-oauth-token');
    expect(fs.lstatSync(token).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(token)).toBe(masterToken);
    expect(fs.readFileSync(token, 'utf8')).toBe('synthetic shared credential');
    for (const name of ['brain', 'conversations']) {
      expect(fs.existsSync(path.join(cli, name))).toBe(false);
      expect(fs.readFileSync(path.join(masterCli, name, 'other-session'), 'utf8')).toBe('synthetic private data');
    }

    fs.writeFileSync(masterToken, 'synthetic refreshed credential');
    expect(fs.readFileSync(token, 'utf8')).toBe('synthetic refreshed credential');
  });

  it('links a login created after the thread HOME was initialized', context => {
    if (!requireFileSymlinks(() => context.skip())) return;
    const token = path.join(threadCli(), 'antigravity-oauth-token');
    expect(fs.existsSync(token)).toBe(false);
    fs.writeFileSync(masterToken, 'synthetic later login');

    threadCli();

    expect(fs.realpathSync(token)).toBe(masterToken);
    expect(fs.readFileSync(token, 'utf8')).toBe('synthetic later login');
  });

  it('preserves a native credential replaced locally without overwriting either copy', context => {
    if (!requireFileSymlinks(() => context.skip())) return;
    fs.writeFileSync(masterToken, 'synthetic shared credential');
    const token = path.join(threadCli(), 'antigravity-oauth-token');
    fs.unlinkSync(token);
    fs.writeFileSync(token, 'synthetic local credential');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});

    threadCli();

    expect(fs.lstatSync(token).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(token, 'utf8')).toBe('synthetic local credential');
    expect(fs.readFileSync(masterToken, 'utf8')).toBe('synthetic shared credential');
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('antigravity-oauth-token replaced its shared link'));
  });

  for (const worker of [false, true]) it(`links both unified entries in a fresh HOME without legacy credentials (worker=${worker})`, context => {
    if (!requireFileSymlinks(() => context.skip())) return;
    executor = new AgyExecutor({} as DirectoryGuard, {
      threadId: worker ? 'synthetic-worker' : 'synthetic-thread', delegationWorker: worker, forceFileTokenStorage: true,
    });
    const masterUnified = path.join(masterCli, unifiedToken);
    const masterSession = path.join(masterCli, unifiedMarker);
    fs.writeFileSync(masterUnified, 'synthetic unified credential');
    fs.writeFileSync(masterSession, 'synthetic unified session');
    const cli = path.join((executor as unknown as { buildEnv(): NodeJS.ProcessEnv }).buildEnv().HOME!, '.gemini', 'antigravity-cli');

    for (const [name, master] of [[unifiedToken, masterUnified], [unifiedMarker, masterSession]]) {
      const linked = path.join(cli, name);
      expect(fs.lstatSync(linked).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(linked)).toBe(master);
    }
    expect(fs.existsSync(path.join(cli, 'antigravity-oauth-token'))).toBe(false);
  });

  it('links legacy and unified entries to their respective master files when they coexist', context => {
    if (!requireFileSymlinks(() => context.skip())) return;
    fs.writeFileSync(masterToken, 'synthetic legacy credential');
    for (const name of [unifiedToken, unifiedMarker]) fs.writeFileSync(path.join(masterCli, name), `synthetic ${name}`);
    const cli = threadCli();

    for (const name of ['antigravity-oauth-token', unifiedToken, unifiedMarker]) {
      expect(fs.lstatSync(path.join(cli, name)).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(path.join(cli, name))).toBe(path.join(masterCli, name));
      expect(fs.readFileSync(path.join(cli, name), 'utf8')).toBe(name === 'antigravity-oauth-token' ? 'synthetic legacy credential' : `synthetic ${name}`);
    }
  });

  it('adopts unified entries on an existing HOME during a later catalog query', async context => {
    if (!requireFileSymlinks(() => context.skip())) return;
    fs.writeFileSync(masterToken, 'synthetic legacy credential');
    const cli = threadCli();
    expect(fs.realpathSync(path.join(cli, 'antigravity-oauth-token'))).toBe(masterToken);
    const masterUnified = path.join(masterCli, unifiedToken);
    const masterSession = path.join(masterCli, unifiedMarker);
    fs.writeFileSync(masterUnified, 'synthetic later unified credential');
    fs.writeFileSync(masterSession, 'synthetic later unified session');
    vi.mocked(execFile).mockImplementation(((_command: string, args: string[], _options: any, callback: any) => {
      expect(args).toEqual(['models']);
      expect(fs.realpathSync(path.join(cli, unifiedToken))).toBe(masterUnified);
      expect(fs.realpathSync(path.join(cli, unifiedMarker))).toBe(masterSession);
      expect(fs.realpathSync(path.join(cli, 'antigravity-oauth-token'))).toBe(masterToken);
      callback(null, 'synthetic-model\tSynthetic Model\n');
    }) as any);

    expect((await executor.listModels())[0].id).toBe('synthetic-model');
  });

  it('preserves regular thread-local unified replacements and every master copy', context => {
    if (!requireFileSymlinks(() => context.skip())) return;
    fs.writeFileSync(masterToken, 'synthetic legacy credential');
    for (const name of [unifiedToken, unifiedMarker]) fs.writeFileSync(path.join(masterCli, name), `master ${name}`);
    const cli = threadCli();
    for (const name of [unifiedToken, unifiedMarker]) {
      const linked = path.join(cli, name);
      fs.unlinkSync(linked);
      fs.writeFileSync(linked, `local ${name}`);
    }
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    threadCli();

    for (const name of [unifiedToken, unifiedMarker]) {
      expect(fs.lstatSync(path.join(cli, name)).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(path.join(cli, name), 'utf8')).toBe(`local ${name}`);
      expect(fs.readFileSync(path.join(masterCli, name), 'utf8')).toBe(`master ${name}`);
    }
    expect(fs.realpathSync(path.join(cli, 'antigravity-oauth-token'))).toBe(masterToken);
  });

  for (const local of ['antigravity-oauth-token', unifiedToken, unifiedMarker]) {
    it(`does not mix a local ${local} login with another profile`, context => {
      if (!requireFileSymlinks(() => context.skip())) return;
      const cli = threadCli();
      fs.writeFileSync(path.join(cli, local), 'synthetic private value');
      for (const name of [unifiedToken, unifiedMarker]) fs.writeFileSync(path.join(masterCli, name), 'synthetic shared value');
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});

      threadCli();

      expect(fs.readdirSync(cli)).toEqual([local]);
      expect(fs.readFileSync(path.join(cli, local), 'utf8')).toBe('synthetic private value');
      expect(warning).toHaveBeenCalledWith(expect.stringContaining(local));
      expect(JSON.stringify(warning.mock.calls)).not.toContain('synthetic private value');
    });
  }

  it('does not mix a live link to another HOME with the current session marker', async context => {
    if (!requireFileSymlinks(() => context.skip())) return;
    const cli = threadCli();
    const other = path.join(root, 'other', '.gemini', 'antigravity-cli', unifiedToken);
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(other, 'synthetic other credential');
    fs.symlinkSync(other, path.join(cli, unifiedToken), 'file');
    fs.writeFileSync(path.join(masterCli, unifiedMarker), '');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    threadCli();
    expect(fs.realpathSync(path.join(cli, unifiedToken))).toBe(other);
    expect(fs.existsSync(path.join(cli, unifiedMarker))).toBe(false);
  });

  it('links the unified session marker even without any file-backed token', context => {
    if (!requireFileSymlinks(() => context.skip())) return;
    const marker = path.join(masterCli, unifiedMarker);
    fs.writeFileSync(marker, '');
    const cli = threadCli();

    expect(fs.realpathSync(path.join(cli, unifiedMarker))).toBe(marker);
    expect(fs.existsSync(path.join(cli, 'antigravity-oauth-token'))).toBe(false);
    expect(fs.existsSync(path.join(cli, unifiedToken))).toBe(false);
  });

  it('never manufactures a marker and follows master rotation and a return to legacy login', context => {
    if (!requireFileSymlinks(() => context.skip())) return;
    const master = path.join(masterCli, unifiedToken);
    const marker = path.join(masterCli, unifiedMarker);
    fs.writeFileSync(master, 'synthetic credential');
    const cli = threadCli();
    expect(fs.realpathSync(path.join(cli, unifiedToken))).toBe(master);
    expect(fs.existsSync(path.join(cli, unifiedMarker))).toBe(false);
    fs.writeFileSync(marker, '');
    threadCli();
    expect(fs.realpathSync(path.join(cli, unifiedMarker))).toBe(marker);
    fs.writeFileSync(master + '.new', 'synthetic replacement');
    fs.renameSync(master + '.new', master);
    expect(fs.readFileSync(path.join(cli, unifiedToken), 'utf8')).toBe('synthetic replacement');
    fs.unlinkSync(marker);
    fs.writeFileSync(masterToken, 'synthetic legacy');
    threadCli();
    expect(fs.existsSync(path.join(cli, unifiedMarker))).toBe(false);
    expect(fs.lstatSync(path.join(cli, unifiedMarker)).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(path.join(cli, path.basename(masterToken)))).toBe(masterToken);
  });

  it('repairs relocated unified files by exact name and rejects a cross-file target', context => {
    if (!requireFileSymlinks(() => context.skip())) return;
    const cli = threadCli();
    const previous = path.join(root, 'old', '.gemini', 'antigravity-cli');
    for (const name of [unifiedToken, unifiedMarker]) {
      fs.writeFileSync(path.join(masterCli, name), 'synthetic');
      fs.symlinkSync(path.join(previous, name), path.join(cli, name), 'file');
    }
    threadCli();
    for (const name of [unifiedToken, unifiedMarker]) {
      expect(fs.realpathSync(path.join(cli, name))).toBe(path.join(masterCli, name));
    }
    const marker = path.join(cli, unifiedMarker);
    fs.unlinkSync(marker);
    fs.symlinkSync(path.join(previous, unifiedToken), marker, 'file');
    const original = fs.readlinkSync(marker);
    expect(() => threadCli()).toThrow('original file store');
    expect(fs.readlinkSync(marker)).toBe(original);
    expect(fs.readdirSync(cli).filter(name => name.startsWith('.remote-cli-login-'))).toEqual([]);
  });

  it('repairs an existing HOME before probing a legacy checkpoint catalog', context => {
    if (!requireFileSymlinks(() => context.skip())) return;
    const cli = threadCli();
    const home = path.dirname(path.dirname(cli));
    for (const name of [unifiedToken, unifiedMarker]) fs.writeFileSync(path.join(masterCli, name), 'synthetic');
    const configuration = createHash('sha256').update(JSON.stringify([
      'synthetic-thread', home, process.cwd(), 'agy', 'previous-model', undefined, true,
    ])).digest('hex');
    vi.mocked(execFileSync).mockImplementationOnce(() => {
      for (const name of [unifiedToken, unifiedMarker]) {
        expect(fs.realpathSync(path.join(cli, name))).toBe(path.join(masterCli, name));
      }
      return 'previous-model\tPrevious Model\n';
    });
    expect(executor['matchesLegacyConfiguration'](configuration, { id: 'id', generation: 'generation', history: 'history' })).toBe(true);
  });

  it('refuses unified-only authentication links in a redirected catalog directory', async context => {
    if (!requireFileSymlinks(() => context.skip())) return;
    fs.writeFileSync(path.join(masterCli, unifiedToken), 'synthetic unified credential');
    const gemini = path.join(fixture.home, '.remote-cli', 'agy-homes', 'synthetic-thread', '.gemini');
    fs.mkdirSync(gemini, { recursive: true });
    const redirect = path.join(root, 'other-directory');
    fs.mkdirSync(redirect);
    fs.symlinkSync(redirect, path.join(gemini, 'antigravity-cli'), 'junction');

    await expect(executor.listModels()).rejects.toThrow('redirected thread HOME');
    expect(fs.readdirSync(redirect)).toEqual([]);
  });
});

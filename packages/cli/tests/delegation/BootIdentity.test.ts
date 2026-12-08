import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';

vi.mock('child_process', async importOriginal => ({
  ...await importOriginal<typeof import('child_process')>(), execFileSync: vi.fn(),
}));
vi.mock('node-machine-id', () => ({ machineIdSync: () => 'synthetic-machine' }));

beforeEach(() => {
  vi.resetModules();
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  vi.mocked(execFileSync).mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe('Windows boot identity deadline', () => {
  it('allows bounded cold CIM startup and caches only a successful observation', async () => {
    vi.mocked(execFileSync).mockReturnValue('2026-01-01T00:00:00.0000000Z\r\n');
    const { bootIdentity } = await import('../../src/delegation/OwnershipRuntime');
    const first = bootIdentity();
    expect(first.boot).toBe('2026-01-01T00:00:00.0000000Z');
    expect(bootIdentity()).toEqual(first);
    expect(execFileSync).toHaveBeenCalledTimes(1);
    expect(execFileSync).toHaveBeenCalledWith('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString("o")'],
      { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  });

  it('propagates a timed-out observation without caching or inventing recovery evidence', async () => {
    const timeout = Object.assign(new Error('Synthetic CIM deadline'), { code: 'ETIMEDOUT' });
    vi.mocked(execFileSync).mockImplementationOnce(() => { throw timeout; });
    const { bootIdentity } = await import('../../src/delegation/OwnershipRuntime');
    expect(() => bootIdentity()).toThrow(timeout);
    vi.mocked(execFileSync).mockReturnValue('synthetic-verified-boot');
    expect(bootIdentity().boot).toBe('synthetic-verified-boot');
    expect(execFileSync).toHaveBeenCalledTimes(2);
  });

  it.each(['', 'x'.repeat(257)])('rejects invalid identity output without caching it', async output => {
    vi.mocked(execFileSync).mockReturnValueOnce(output).mockReturnValue('synthetic-verified-boot');
    const { bootIdentity } = await import('../../src/delegation/OwnershipRuntime');
    expect(() => bootIdentity()).toThrow('boot identity is unavailable');
    expect(bootIdentity().boot).toBe('synthetic-verified-boot');
  });
});

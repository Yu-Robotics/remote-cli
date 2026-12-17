import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initCommand } from '../../src/commands/init';
import { ConfigManager } from '../../src/config/ConfigManager';
import { machineId } from 'node-machine-id';
import axios from 'axios';
import os from 'os';
import path from 'path';

// Mock dependencies
vi.mock('../../src/config/ConfigManager');
vi.mock('node-machine-id');
vi.mock('axios');
vi.mock('ora', () => ({
  default: vi.fn(() => ({
    start: vi.fn().mockReturnThis(),
    succeed: vi.fn().mockReturnThis(),
    fail: vi.fn().mockReturnThis(),
    text: '',
  })),
}));

describe('explicit text-only init command', () => {
  let mockConfig: any;
  const mockMachineId = machineId as any;
  const mockAxios = axios as any;
  const originalEuid = Object.getOwnPropertyDescriptor(process, 'geteuid');
  function linuxUser(uid: number | undefined) {
    vi.spyOn(os, 'platform').mockReturnValue('linux');
    Object.defineProperty(process, 'geteuid', { configurable: true, value: uid === undefined ? undefined : () => uid });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(os.tmpdir(), 'remote-cli-init-fixture'));
    vi.spyOn(os, 'hostname').mockReturnValue('synthetic-device');

    mockConfig = {
      set: vi.fn(),
      get: vi.fn(),
      has: vi.fn(() => false),
      getAll: vi.fn(() => ({})),
    };
    (ConfigManager.initialize as any).mockResolvedValue(mockConfig);

    mockMachineId.mockResolvedValue('test-machine-id-12345');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (originalEuid) Object.defineProperty(process, 'geteuid', originalEuid);
    else delete process.geteuid;
    vi.clearAllMocks();
  });

  describe('first time initialization', () => {
    it.each(['darwin', 'win32', 'freebsd'] as const)('keeps machine-based IDs on %s', async platform => {
      vi.spyOn(os, 'platform').mockReturnValue(platform);
      const serverUrl = 'https://router.example.com';
      const deviceId = `dev_${platform}_test-machine`;
      mockAxios.post.mockResolvedValue({
        data: {
          success: true,
          bindingCode: 'ABC-123-XYZ',
          expiresAt: Date.now() + 300000,
        },
      });

      const result = await initCommand({ withFiles: false, serverUrl });

      expect(mockAxios.post).toHaveBeenCalledWith(`${serverUrl}/api/bind/request`,
        { deviceId, deviceName: 'synthetic-device', platform: os.platform() }, expect.any(Object));
      expect(result).toMatchObject({ success: true, deviceId, bindingCode: 'ABC-123-XYZ' });
      expect(mockConfig.set).toHaveBeenCalledWith('deviceId', deviceId);
      expect(mockConfig.set).toHaveBeenCalledWith('serverUrl', serverUrl);
    });

    it('separates Linux users, including root, and uses the full machine identity across retries', async () => {
      const options = { withFiles: false, serverUrl: 'https://router.example.com' };
      mockAxios.post.mockResolvedValue({ data: { success: true, bindingCode: 'ABC-123-XYZ' } });
      linuxUser(0);
      const first = await initCommand(options);
      expect(first.deviceId).toMatch(/^dev_linux_u[a-f0-9]{24}$/);
      expect(mockAxios.post.mock.calls[0][1]).toEqual({
        deviceId: first.deviceId, deviceName: 'synthetic-device', platform: 'linux',
      });
      expect(mockConfig.set).toHaveBeenCalledWith('deviceId', first.deviceId);
      vi.stubEnv('USER', 'different-login');
      vi.stubEnv('LOGNAME', 'different-login');
      expect((await initCommand(options)).deviceId).toBe(first.deviceId);
      linuxUser(1001);
      const second = await initCommand(options);
      expect(second.success).toBe(true);
      expect(second.deviceId).not.toBe(first.deviceId);
      mockMachineId.mockResolvedValue('test-machine-id-67890');
      const otherMachine = await initCommand(options);
      expect(otherMachine.success).toBe(true);
      expect(otherMachine.deviceId).not.toBe(second.deviceId);
    });

    it.each([undefined, -1, 1.5])('refuses to share a machine ID when the Linux UID is %s', async uid => {
      linuxUser(uid);
      const result = await initCommand({ withFiles: false, serverUrl: 'https://router.example.com' });
      expect(result.success).toBe(false);
      expect(result.error).toContain('UID');
      expect(mockAxios.post).not.toHaveBeenCalled();
      expect(mockConfig.set).not.toHaveBeenCalled();
    });

    it('should handle server connection errors', async () => {
      mockAxios.post.mockRejectedValue(new Error('Network error'));

      const result = await initCommand({
        withFiles: false,
        serverUrl: 'https://test-server.com',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Network error');
    });
  });

  describe('already initialized', () => {
    it('should detect existing device ID', async () => {
      mockConfig.has.mockReturnValue(true);
      mockConfig.get.mockReturnValue('dev_existing_12345');

      const result = await initCommand({
        withFiles: false,
        serverUrl: 'https://test-server.com',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('already initialized');
      expect(mockAxios.post).not.toHaveBeenCalled();
    });

    it('preserves an existing Linux ID when requesting a new binding code with --force', async () => {
      linuxUser(1001);
      mockConfig.has.mockReturnValue(true);
      mockConfig.get.mockReturnValue('dev_linux_0123456789ab');

      mockAxios.post.mockResolvedValue({
        data: {
          success: true,
          bindingCode: 'NEW-123-ABC',
          deviceId: 'dev_new_67890',
          expiresAt: Date.now() + 300000,
        },
      });

      const result = await initCommand({
        withFiles: false,
        serverUrl: 'https://test-server.com',
        force: true,
      });

      expect(result.success).toBe(true);
      expect(result.bindingCode).toBe('NEW-123-ABC');
      expect(result.deviceId).toBe('dev_linux_0123456789ab');
      expect(mockAxios.post.mock.calls[0][1].deviceId).toBe(result.deviceId);
      expect(mockMachineId).not.toHaveBeenCalled();
    });

    it.each(['', 'invalid id', null, 23])('refuses an invalid saved Linux ID on --force (%s)', async deviceId => {
      linuxUser(1001);
      mockConfig.has.mockReturnValue(true);
      mockConfig.get.mockReturnValue(deviceId);
      const result = await initCommand({ withFiles: false, serverUrl: 'https://router.example.com', force: true });
      expect(result.success).toBe(false);
      expect(result.error).toContain('device ID');
      expect(mockAxios.post).not.toHaveBeenCalled();
      expect(mockConfig.set).not.toHaveBeenCalled();
    });
  });

  describe('directory configuration', () => {
    it('should accept allowed directories during init', async () => {
      mockAxios.post.mockResolvedValue({
        data: {
          success: true,
          bindingCode: 'ABC-123-XYZ',
          deviceId: 'dev_test_12345',
          expiresAt: Date.now() + 300000,
        },
      });

      await initCommand({
        withFiles: false,
        serverUrl: 'https://test-server.com',
        allowedDirs: ['~/projects', '~/work'],
      });

      expect(mockConfig.set).toHaveBeenCalledWith(
        'security.allowedDirectories',
        ['~/projects', '~/work']
      );
    });

    it('should use default allowed directories if not specified', async () => {
      mockAxios.post.mockResolvedValue({
        data: {
          success: true,
          bindingCode: 'ABC-123-XYZ',
          deviceId: 'dev_test_12345',
          expiresAt: Date.now() + 300000,
        },
      });

      await initCommand({
        withFiles: false,
        serverUrl: 'https://test-server.com',
      });

      expect(mockConfig.set).toHaveBeenCalledWith(
        'security.allowedDirectories',
        expect.arrayContaining([expect.stringMatching(/^~?[/\\]|^[a-zA-Z]:[/\\]/)])
      );
    });
  });

  describe('error handling', () => {
    it('should handle invalid server URL', async () => {
      const result = await initCommand({
        withFiles: false,
        serverUrl: 'invalid-url',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });

    it('should handle server returning error response', async () => {
      mockAxios.post.mockResolvedValue({
        data: {
          success: false,
          error: 'Server internal error',
        },
      });

      const result = await initCommand({
        withFiles: false,
        serverUrl: 'https://test-server.com',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Server internal error');
    });

    it('should handle machine ID generation failure', async () => {
      mockMachineId.mockRejectedValue(new Error('Cannot read machine ID'));

      const result = await initCommand({
        withFiles: false,
        serverUrl: 'https://test-server.com',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });
  });
});

import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import Koa from 'koa';
import { expect, it, vi } from 'vitest';
import { BindingManager } from '../../../router/src/binding/BindingManager';
import type { ConfigManager as RouterConfig } from '../../../router/src/config/ConfigManager';
import { FeishuLongConnHandler } from '../../../router/src/feishu/FeishuLongConnHandler';
import { RouterServer } from '../../../router/src/server';
import { JsonStore } from '../../../router/src/storage/JsonStore';
import { DEFAULT_CONFIG } from '../../../router/src/types/config';
import { WebSocketClient } from '../../src/client/WebSocketClient';
import { enableFiles } from '../../src/commands/files';
import { initCommand } from '../../src/commands/init';
import { ConfigManager } from '../../src/config/ConfigManager';
import { ensureIdentity, loadIdentity } from '../../src/files/DeviceIdentity';

vi.mock('../../../router/src/feishu/FeishuLongConnHandler');
vi.mock('node-machine-id', () => ({ machineId: async () => '0123456789abcdef'.repeat(4) }));

const machineId = 'dev_linux_0123456789ab';
const customId = 'dev_linux_0123456789abcdef0123456789abcdef';

it.each([
  { sameOwner: true, firstId: undefined, secondId: undefined },
  { sameOwner: false, firstId: undefined, secondId: undefined },
  { sameOwner: true, firstId: machineId, secondId: undefined },
  { sameOwner: true, firstId: machineId, secondId: customId },
])('keeps two Linux logins independently authenticated and routable (%j)', async ({ sameOwner, firstId, secondId }) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'linux-binding-')));
  const originalEuid = Object.getOwnPropertyDescriptor(process, 'geteuid');
  const clients: WebSocketClient[] = [];
  let router: RouterServer | undefined;
  try {
    let home = root;
    vi.spyOn(os, 'homedir').mockImplementation(() => home);
    vi.spyOn(os, 'hostname').mockReturnValue('workstation');
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    vi.stubEnv('no_proxy', '127.0.0.1');
    const store = new JsonStore(path.join(root, 'bindings.json'), 0);
    await store.initialize();
    const bindings = new BindingManager(store);
    const values = { ...DEFAULT_CONFIG, server: { ...DEFAULT_CONFIG.server, host: '127.0.0.1', port: 0 },
      tips: { enabled: false } };
    const listen = vi.spyOn(Koa.prototype, 'listen');
    router = new RouterServer({ getConfigPath: () => path.join(root, 'router.json'),
      get(section: keyof typeof values, key?: string) { return key ? Reflect.get(values[section], key) : values[section]; },
    } as RouterConfig, store);
    const feishu = vi.mocked(vi.mocked(FeishuLongConnHandler).mock.instances.at(-1)!);
    const hub = feishu.setConnectionHub.mock.calls[0][0];
    await router.start();
    const http: Server = listen.mock.results[0].value;
    if (!http.listening) await once(http, 'listening');
    const serverUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

    async function approve(owner: string, code: string, id: string, alreadyBound: boolean) {
      const bound = await bindings.redeemBindingCode(owner, code, 'Device',
        feishu.onApproveDeviceKey, feishu.onDeviceEnrollmentBoundary);
      expect(bound?.alreadyBound).toBe(alreadyBound);
      await feishu.onDeviceBound!(id);
    }

    async function connect(uid: number, owner: string, savedId?: string) {
      home = path.join(root, String(uid));
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      const config = await ConfigManager.initialize();
      const dir = config.getConfigDir();
      if (savedId) {
        await config.set('deviceId', savedId);
        await config.set('serverUrl', serverUrl);
        if (savedId === customId) {
          // An older CLI enrolled a manually assigned ID with files enable.
          await approve(owner, (await enableFiles()).bindingCode, savedId, false);
        } else {
          const key = await ensureIdentity(dir, serverUrl, savedId);
          const challenge = await bindings.generateBindingCode(savedId, 'workstation', key.publicKey);
          await approve(owner, challenge.code, savedId, false);
        }
      }
      const oldKey = savedId ? await loadIdentity(dir, serverUrl, savedId) : undefined;
      // Simulate the effective UID only for initialization. File ownership checks use the real process.
      const platform = vi.spyOn(os, 'platform').mockReturnValue('linux');
      Object.defineProperty(process, 'geteuid', { configurable: true, value: () => uid });
      const result = await initCommand({ serverUrl, force: !!savedId });
      platform.mockRestore();
      if (originalEuid) Object.defineProperty(process, 'geteuid', originalEuid);
      else delete process.geteuid;
      expect(result.success, result.error).toBe(true);
      const id = result.deviceId!;
      expect((await ConfigManager.initialize()).get('deviceId')).toBe(id);
      const key = await loadIdentity(dir, serverUrl, id);
      expect(key).toBeDefined();
      if (savedId) {
        expect(id).toBe(savedId);
        expect(key!.publicKey).toBe(oldKey!.publicKey);
      }
      if (savedId === customId) {
        // Even without redeeming a fresh code, the original key must authenticate.
        expect((await bindings.verifyBindingCode(result.bindingCode!))?.devicePublicKey).toBe(key!.publicKey);
      } else {
        await approve(owner, result.bindingCode!, id, !!savedId);
      }
      const ws = new WebSocketClient(serverUrl.replace('http:', 'ws:') + '/ws', id,
        { identityLoader: () => loadIdentity(dir, serverUrl, id) });
      clients.push(ws);
      const messages: string[] = [];
      ws.onMessage(message => { if (message.type === 'command') messages.push(message.content); });
      await ws.connect();
      await vi.waitFor(() => expect(hub.getAuthenticatedRoute(id)?.openId).toBe(owner), { timeout: 3000, interval: 10 });
      return { id, owner, messages, publicKey: key!.publicKey };
    }

    const first = await connect(1001, 'first-owner', firstId);
    const second = await connect(1002, sameOwner ? first.owner : 'second-owner', secondId);
    expect(first.id).not.toBe(second.id);
    expect(first.publicKey).not.toBe(second.publicKey);
    expect(await bindings.getUserDevices(first.owner)).toHaveLength(sameOwner ? 2 : 1);
    if (sameOwner) {
      expect(feishu.deviceLabel!(first.owner, first.id)).not.toBe(feishu.deviceLabel!(second.owner, second.id));
      await feishu.onAliasCommand!(second.owner, second.id, 'Second login');
      expect(feishu.deviceLabel!(first.owner, first.id)).toBe('workstation');
      expect(feishu.deviceLabel!(second.owner, second.id)).toBe('Second login');
    } else {
      await expect(feishu.onAliasCommand!(first.owner, second.id, 'Wrong owner')).rejects.toThrow('Unknown device selector');
    }
    for (const { id, owner } of [first, second]) {
      expect(hub.getAuthenticatedRoute(id)?.openId).toBe(owner);
      expect(await hub.sendToDevice(id, { type: 'command', openId: owner, content: id })).toBe(true);
    }
    await vi.waitFor(() => {
      expect(first.messages).toEqual([first.id]);
      expect(second.messages).toEqual([second.id]);
    });
  } finally {
    if (originalEuid) Object.defineProperty(process, 'geteuid', originalEuid);
    else delete process.geteuid;
    for (const client of clients) client.disconnect();
    try { await router?.stop(); } finally {
      vi.restoreAllMocks();
      vi.clearAllMocks();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }
});

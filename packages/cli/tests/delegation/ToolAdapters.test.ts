import { fullPrompt, fullPromptRecord } from '../scheduling/fullPromptFixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import ts from 'typescript';
import registerPiTools from '../../src/delegation/piExtension';
import { DelegationBridge } from '../../src/delegation/DelegationBridge';
import { buildPiRpcArgs } from '../../src/executor/pi/PiTypes';
import { DELEGATION_INSTRUCTIONS, DELEGATION_TOOLS } from '../../src/delegation/contract';
import { SCHEDULE_TOOLS } from '../../src/scheduling/toolContract';
import { ScheduleToolOperations } from '../../src/scheduling/ScheduleToolScope';

describe('native delegation tool adapters', () => {
  let bridge: DelegationBridge;
  let retire: () => void;
  let directory: string;
  let child: ChildProcessWithoutNullStreams | undefined;
  let connection: { url: string; token: string };
  const pending = new Map<number, (response: any) => void>();

  beforeEach(async () => {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'delegation-adapter-')));
    bridge = new DelegationBridge(); connection = await bridge.start();
    retire = bridge.activate(async (name, args) => ({ name, args, marker: 'ok' }));
  });
  afterEach(async () => {
    if (child) {
      child.stdin.end();
      await new Promise<void>(resolve => { if (child!.exitCode !== null) resolve(); else child!.once('close', () => resolve()); });
      child = undefined;
    }
    await bridge.close(); vi.unstubAllEnvs();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it.each(['delegation', 'scheduling'] as const)('exposes %s through real MCP stdio and preserves Unicode split across frames', async group => {
    connection = await bridge.start([group]);
    for (const file of ['delegation/contract', 'delegation/mcpServer', 'managed/tools', 'scheduling/toolContract']) {
      const source = await fs.readFile(path.join(__dirname, '../../src', `${file}.ts`), 'utf8');
      const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
      await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
      await fs.writeFile(path.join(directory, `${file}.js`), compiled);
    }
    child = spawn(process.execPath, [path.join(directory, 'delegation/mcpServer.js')], {
      env: { ...process.env, REMOTE_CLI_TOOL_GROUPS: JSON.stringify([group]), REMOTE_CLI_DELEGATION_URL: connection.url, REMOTE_CLI_DELEGATION_TOKEN: connection.token },
      stdio: 'pipe',
    });
    let buffer = '';
    child.stdout.setEncoding('utf8').on('data', data => {
      buffer += data; let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const message = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
        pending.get(message.id)?.(message.result); pending.delete(message.id);
      }
    });
    const request = (id: number, method: string, params = {}) => new Promise<any>(resolve => {
      pending.set(id, resolve); child!.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    child.stdin.write('null\nnot-json\n');
    expect(await request(1, 'initialize', { protocolVersion: '2024-11-05' })).toMatchObject({ capabilities: { tools: {} } });
    const tools = await request(2, 'tools/list');
    if (group === 'scheduling') {
      expect(tools.tools).toEqual(SCHEDULE_TOOLS);
      const run = vi.fn(async () => []);
      const deleteCleanup = vi.fn(async () => ({ absentIds: ['native-a'], warning: 'Current host only' }));
      const purge = vi.fn(async () => ({ selectedIds: ['managed-a'], removedIds: ['managed-a'], alreadyRemovedIds: [], pending: [], errors: [] }));
      const scope = new ScheduleToolOperations().scope({ owner: { threadId: 'thread', openId: 'owner', generation: 'current' },
        messageId: 'foreground', backend: 'dsh', current: () => true, get: async () => fullPromptRecord(), run, deleteCleanup, purge, present: async () => 'Delivered' });
      retire = bridge.activate((name, args) => scope.invoke(name, args));
      const args = { requestId: 'native-request', when: { kind: 'after', amount: 5, unit: 'm' }, prompt: 'Synthetic task' };
      const first = await request(3, 'tools/call', { name: 'remote_cli_schedule_create', arguments: args });
      expect(JSON.parse(first.content[0].text)).toMatchObject({ status: 'succeeded' });
      expect(await request(4, 'tools/call', { name: 'remote_cli_schedule_create', arguments: args })).toEqual(first);
      expect(run).toHaveBeenCalledOnce();
      const deleted = await request(5, 'tools/call', { name: 'remote_cli_schedule_cleanup_delete', arguments: {
        requestId: 'delete', token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', nativeIds: ['native-a'] } });
      expect(JSON.parse(deleted.content[0].text)).toMatchObject({ status: 'succeeded', cleanup: { absentIds: ['native-a'] } });
      const purged = await request(6, 'tools/call', { name: 'remote_cli_schedule_purge', arguments: { requestId: 'purge', scheduleIds: ['managed-a'] } });
      expect(JSON.parse(purged.content[0].text)).toMatchObject({ status: 'succeeded', purge: { removedIds: ['managed-a'] } });
      expect(deleteCleanup).toHaveBeenCalledOnce(); expect(purge).toHaveBeenCalledOnce();
      const detail = await request(7, 'tools/call', { name: 'remote_cli_schedule_get', arguments: { scheduleId: 'synthetic-task' } });
      expect(JSON.parse(detail.content[0].text)).toEqual({ status: 'succeeded', schedule: {
        id: 'synthetic-task', state: 'completed', backend: 'codex', rule: fullPromptRecord().rule,
        prompt: fullPrompt, promptBytes: 16384, error: 'e'.repeat(4096),
      } });
      const invalid = await request(8, 'tools/call', { name: 'remote_cli_schedule_get', arguments: { scheduleId: 'constructor' } });
      expect(invalid.isError).toBe(true);
      await scope.close(); return;
    }
    expect(tools.tools).toHaveLength(DELEGATION_TOOLS.length);
    expect(tools.tools).toEqual(expect.arrayContaining([...DELEGATION_TOOLS]));
    const delegate = tools.tools.find((tool: any) => tool.name === 'remote_cli_delegate');
    expect(delegate.description).toContain('including the coordinator backend');
    expect(delegate.description).toContain('independent sessions, never the coordinator conversation');
    expect(delegate.inputSchema.properties.mode.description).toContain('Sandboxed coordinators cannot launch managed workers');
    expect(delegate.inputSchema.properties.parallelReview.type).toBe('boolean');
    expect(delegate.description).toContain('parallelReview=true');
    expect(DELEGATION_INSTRUCTIONS).toContain('parallelReview=true');
    expect(DELEGATION_INSTRUCTIONS).toContain('including the coordinator backend');
    expect(DELEGATION_INSTRUCTIONS).toContain('Workers cannot delegate recursively');
    expect(delegate.description).toContain('nested Git metadata/history');
    expect(delegate.description).toContain('Uninitialized submodule paths remain empty');
    const response = new Promise<any>(resolve => pending.set(3, resolve));
    const encoded = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'remote_cli_delegate', arguments: { backend: 'pi', objective: 'Read \u00e9vidence', parallelReview: true } } }) + '\n');
    const split = encoded.indexOf(Buffer.from('\u00e9')) + 1;
    child.stdin.write(encoded.subarray(0, split));
    await new Promise(resolve => setTimeout(resolve, 10));
    child.stdin.write(encoded.subarray(split));
    const result = await response;
    expect(JSON.parse(result.content[0].text).args).toMatchObject({ objective: 'Read \u00e9vidence', parallelReview: true });
    const malformedArgs = await request(5, 'tools/call', { name: 'remote_cli_delegate', arguments: [] });
    expect(JSON.parse(malformedArgs.content[0].text).args).toEqual({});
    retire();
    expect(await request(4, 'tools/call', { name: 'remote_cli_list_backends', arguments: {} })).toMatchObject({ isError: true });
  });

  it('adds Pi tools without disabling its built-in tools and propagates cancellation', async () => {
    vi.stubEnv('REMOTE_CLI_TOOL_GROUPS', '');
    vi.stubEnv('REMOTE_CLI_DELEGATION_URL', connection.url);
    vi.stubEnv('REMOTE_CLI_DELEGATION_TOKEN', connection.token);
    const tools: any[] = [];
    registerPiTools({ registerTool: (tool: unknown) => tools.push(tool) });
    expect(tools).toHaveLength(DELEGATION_TOOLS.length);
    for (const { name, description, inputSchema } of DELEGATION_TOOLS) {
      expect(tools.find(tool => tool.name === name)).toMatchObject({ description, parameters: inputSchema });
    }
    expect(tools.map(tool => tool.name)).toContain('remote_cli_integrate');
    const list = tools.find(tool => tool.name === 'remote_cli_list_backends');
    const result = await list.execute('list', {});
    expect(JSON.parse(result.content[0].text)).toEqual({ name: 'remote_cli_list_backends', args: {}, marker: 'ok' });
    const controller = new AbortController(); controller.abort();
    await expect(list.execute('cancelled', {}, controller.signal)).rejects.toThrow();
    const launch = buildPiRpcArgs({ delegation: connection });
    expect(launch.args).toContain('--extension');
    expect(launch.args).not.toContain('--no-builtin-tools');
    retire();
    await expect(list.execute('expired', {})).rejects.toThrow('No active');
  });

  it('registers only scheduling on Pi when delegation is disabled', async () => {
    connection = await bridge.start(['scheduling']);
    vi.stubEnv('REMOTE_CLI_TOOL_GROUPS', '["scheduling"]');
    vi.stubEnv('REMOTE_CLI_DELEGATION_URL', connection.url);
    vi.stubEnv('REMOTE_CLI_DELEGATION_TOKEN', connection.token);
    const tools: any[] = [];
    registerPiTools({ registerTool: tool => tools.push(tool) });
    expect(tools.map(tool => tool.name)).toEqual(SCHEDULE_TOOLS.map(tool => tool.name));
    const capabilities = tools.find(tool => tool.name === 'remote_cli_schedule_capabilities');
    const result = await capabilities.execute('capabilities', {});
    expect(JSON.parse(result.content[0].text)).toMatchObject({ name: 'remote_cli_schedule_capabilities' });
    const run = vi.fn(async () => []);
    const scope = new ScheduleToolOperations().scope({ owner: { threadId: 'original-thread', openId: 'owner', generation: 'current' },
      messageId: 'foreground', backend: 'pi', current: () => true, get: async () => fullPromptRecord(), run, present: async () => 'Delivered' });
    retire = bridge.activate((name, args) => scope.invoke(name, args));
    try {
      const get = tools.find(tool => tool.name === 'remote_cli_schedule_get');
      const detail = await get.execute('read', { scheduleId: 'synthetic-task' });
      expect(JSON.parse(detail.content[0].text).schedule.prompt).toBe(fullPrompt);
      expect(detail.details.schedule.promptBytes).toBe(16384);
      const create = tools.find(tool => tool.name === 'remote_cli_schedule_create');
      const cancel = tools.find(tool => tool.name === 'remote_cli_schedule_cancel');
      const args = { requestId: 'daily-review', when: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' }, prompt: 'Review the open changes.' };
      const created = await create.execute('tool-call', args);
      expect(created.details).toMatchObject({ status: 'succeeded', scheduleId: expect.stringMatching(/^managed-/) });
      expect(await create.execute('retried-call', args)).toEqual(created);
      expect(run).toHaveBeenCalledOnce();
      const cancelled = await cancel.execute('cancel-call', { requestId: 'cancel-review', scheduleId: created.details.scheduleId });
      expect(cancelled.details).toMatchObject({ status: 'succeeded' });
      expect(run.mock.calls).toHaveLength(2);
    } finally { await scope.close(); }
  });
});

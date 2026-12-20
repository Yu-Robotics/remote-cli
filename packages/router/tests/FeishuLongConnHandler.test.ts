import { imageSamples } from '../../cli/tests/fixtures/imageSamples';
import { UnifiedThreadManager } from '../src/binding/UnifiedThreadManager';
import { scheduledResultIntro } from '../src/utils/ScheduledResultCard';
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { FeishuLongConnHandler } from '../src/feishu/FeishuLongConnHandler';
import { BindingManager } from '../src/binding/BindingManager';
import { ConnectionHub } from '../src/websocket/ConnectionHub';
import * as lark from '@larksuiteoapi/node-sdk';
import * as fs from 'fs/promises';
import { createDelegationProgressElements, createMarkdownElement, createToolCallElement } from '../src/utils/ToolFormatter';
import { CARD_TABLE_LIMIT, countCardTables } from '../src/utils/CardTables';
import { WorkerContextCards, workerContextControl } from '../src/feishu/WorkerContextCards';
import { InlineFileCards } from '../src/output/InlineFileCards';
import os from 'os';
import path from 'path';
import { outputFileEntryCard } from '../src/output/OutputFileCards';
import { OutputTransfers } from '../src/output/OutputTransfers';
import { RETIRED_MACHINE_COMMAND_MESSAGE } from '../src/feishu/RetiredCommands';

// Mock dependencies
vi.mock('../src/binding/BindingManager');
vi.mock('../src/websocket/ConnectionHub');
vi.mock('@larksuiteoapi/node-sdk');

describe('FeishuLongConnHandler', () => {
  let handler: FeishuLongConnHandler;
  let mockBindingManager: any;
  let mockConnectionHub: any;
  let mockClient: any;

  it('rejects failed or unconfirmed interactive patches and retains their header', async () => {
    const header = { title: { tag: 'plain_text', content: 'Devices & threads' } };
    for (const response of [{ code: 123 }, {}]) {
      mockClient.im.message.patch.mockResolvedValueOnce(response);
      await expect(handler.updateApprovalCard('manager', [], header)).rejects.toThrow('not confirmed');
    }
    mockClient.im.message.patch.mockResolvedValueOnce({ code: 0 });
    await expect(handler.updateApprovalCard('manager', [], header)).resolves.toBeUndefined();
    expect(JSON.parse(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content).header).toEqual(header);
  });

  it('reports manager creation failure as an error toast instead of success', async () => {
    handler.threadManager = { open: vi.fn().mockRejectedValue(new Error('Could not open device controls. Retry /thread.')),
      acknowledge: (_owner: string, operation: Promise<string>) => operation, callbackCurrent: () => () => true } as any;
    const result = await handler.handleCardAction({ operator: { open_id: 'owner' },
      action: { value: { action: 'thread_manager_open' } } });
    expect(result).toEqual({ toast: { type: 'error', content: 'Could not open device controls. Retry /thread.' } });
  });

  it('preserves a full fenced schedule instruction through ordinary cards and text fallback', async () => {
    const prefix = 'Synthetic \u4efb\u52a1 \ud83d\ude80\r\n  spaces  \r\n````example\n![image](https://example.com/image.png)\n| a | b |\n| --- | --- |\n<details><summary>Literal</summary>Body</details>\n````\n';
    const prompt = prefix + 'x'.repeat(16384 - Buffer.byteLength(prefix + '\nEnd', 'utf8')) + '\nEnd';
    const output = 'Stored task instruction:\n`````text\n' + prompt + '\n`````';
    const elements = [createMarkdownElement(output)];
    expect(elements[0].content).toBe(output);
    expect(await handler.updateStreamingMessage('root', elements, 'synthetic-owner')).toBe(true);
    let sent = JSON.parse(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content).body.elements;
    expect(sent.some((item: any) => item.content === output)).toBe(true);
    expect(sent.some((item: any) => item.tag === 'collapsible_panel' || item.tag === 'img' || item.tag === 'table')).toBe(false);
    mockClient.im.message.patch.mockResolvedValueOnce({ code: 230099,
      msg: 'Failed to create card content, ext=ErrCode: 11311; ErrMsg: markdown content parse error; ErrorValue: markdown;' });
    expect(await handler.finalizeStreamingMessage('root', elements, undefined, 'synthetic-owner')).toBe(true);
    sent = JSON.parse(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content).body.elements;
    expect(sent.some((item: any) => item.content?.includes(output))).toBe(true);
    await handler.sendMessage('synthetic-owner', output);
    const plain = mockClient.im.message.create.mock.calls.at(-1)[0].data;
    expect(plain.msg_type).toBe('text'); expect(JSON.parse(plain.content).text).toBe(output);
  });

  it('keeps scheduled result hierarchy through creation, streaming, finalization and fallback', async () => {
    mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'root' } });
    const intro = scheduledResultIntro('codex', 'Synthetic task preview');
    const output = 'Result before\n<details>\n<summary>Evidence</summary>\nFull evidence\n</details>\nResult after';
    await handler.sendStreamingStart('owner', 'Scheduled task result', 'Synthetic thread', undefined, 'task', intro);
    const created = JSON.parse(mockClient.im.message.create.mock.calls.at(-1)[0].data.content);
    expect(created.header).toEqual({ template: 'purple', title: { tag: 'plain_text', content: '⏰ Synthetic thread · Scheduled' } });
    const initial = created.body.elements;
    expect(initial.find((e: any) => e.element_id === 'scheduled_result_task')).toMatchObject({ expanded: false });
    const body = [...intro, { tag: 'markdown', content: output }];
    await handler.updateStreamingMessage('root', [...intro, { tag: 'markdown', content: 'Result before\n<details>\n<summary>Evidence</summary>\nPartial' }], 'owner', 'Synthetic thread');
    expect(JSON.stringify(mockClient.im.message.patch.mock.calls.at(-1))).toContain('<details>');
    await handler.updateStreamingMessage('root', body, 'owner', 'Synthetic thread');
    let rendered = JSON.parse(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content).body.elements;
    expect(rendered.find((e: any) => e.header?.title?.content === 'Evidence')).toMatchObject({ expanded: false });
    expect(rendered.findIndex((e: any) => e.content === 'Result after')).toBeLessThan(rendered.findIndex((e: any) => e.element_id === 'scheduled_result_task'));
    mockClient.im.message.patch.mockResolvedValueOnce({ code: 230099,
      msg: 'Failed to create card content, ext=ErrCode: 11311; ErrMsg: markdown content parse error; ErrorValue: markdown;' });
    expect(await handler.finalizeStreamingMessage('root', body, undefined, 'owner', undefined, 'Synthetic thread')).toBe(true);
    expect(JSON.parse(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content).header).toEqual(created.header);
    rendered = JSON.parse(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content).body.elements;
    for (const value of ['Result before', 'Full evidence', 'Result after', 'Synthetic task preview', 'Completed']) {
      expect(JSON.stringify(rendered)).toContain(value);
    }
    expect(rendered.filter((e: any) => e.tag === 'collapsible_panel')).toHaveLength(2);
  });

  it('preserves original scheduled Markdown tables and headings through initial, update, final, fallback and continuation cards', async () => {
    let nextCard = 0;
    mockClient.im.message.create.mockImplementation(async () => ({ data: { message_id: `result-${++nextCard}` } }));
    const intro = scheduledResultIntro('codex', 'Synthetic preview');
    const prefix = 'Status: $1,234.56.\n';
    const heading = '## Synthetic review\n';
    const table = '| Field | Result |\n| --- | --- |\n| Metric | Full value |\n';
    const body = [...intro, { tag: 'markdown', content: prefix + heading + table }];
    const elements = (call: any) => JSON.parse(call[0].data.content).body.elements;
    const check = (items: any[]) => {
      expect(items.some(e => e.content === prefix + heading + table)).toBe(true);
      expect(items.some(e => e.tag === 'column_set')).toBe(false);
      expect(items.filter(e => e.tag === 'hr' && e.element_id === 'scheduled_result_separator')).toHaveLength(1);
      expect(countCardTables(items)).toBe(1);
    };
    await handler.sendStreamingStart('owner', '', 'Synthetic thread', undefined, 'task', body);
    check(elements(mockClient.im.message.create.mock.calls.at(-1)));
    // Stream snapshots may stop inside a heading marker; accumulated text owns the boundary.
    await handler.updateStreamingMessage('root', [...intro, { tag: 'markdown', content: prefix + '#' }], 'owner');
    await handler.updateStreamingMessage('root', body, 'owner');
    check(elements(mockClient.im.message.patch.mock.calls.at(-1)));
    expect(await handler.finalizeStreamingMessage('root', body, undefined, 'owner')).toBe(true);
    check(elements(mockClient.im.message.patch.mock.calls.at(-1)));
    mockClient.im.message.patch.mockResolvedValueOnce({ code: 230099,
      msg: 'Failed to create card content, ext=ErrCode: 11311; ErrMsg: markdown content parse error; ErrorValue: markdown;' });
    expect(await handler.finalizeStreamingMessage('root', body, undefined, 'owner')).toBe(true);
    expect(elements(mockClient.im.message.patch.mock.calls.at(-1)).some((e: any) => e.content?.includes(prefix + heading + table))).toBe(true);
    mockClient.im.message.patch.mockClear(); mockClient.im.message.create.mockClear();
    // Native Markdown uses fewer elements than 311 label/value groups; exceed its card budget.
    const rows = Array.from({ length: 1500 }, (_, i) => `| Row ${i} | ${'Long content '.repeat(100)}END-${i} |\n`);
    const largeTable = '| Field | Result |\n| --- | --- |\n' + rows.join('');
    expect(await handler.finalizeStreamingMessage('overflow-root', [...intro, { tag: 'markdown', content: prefix + heading + largeTable }], undefined, 'owner')).toBe(true);
    const cards = [...mockClient.im.message.patch.mock.calls, ...mockClient.im.message.create.mock.calls].map(elements);
    expect(cards.length).toBeGreaterThan(1);
    expect(cards.some(card => countCardTables(card) > 0)).toBe(true);
    expect(cards.flat().some(e => e.tag === 'column_set')).toBe(false);
    const chunks = cards.flat().filter(e => e.tag === 'markdown' && e.content && !e.element_id
      && (e.content.includes('|') || e.content.includes('Long content')));
    expect(chunks.map(e => e.content).join('')).toBe(prefix + heading + largeTable);
  });

  it('preserves all scheduled disclosure chunks and task preview across overflow cards', async () => {
    let nextCard = 0;
    mockClient.im.message.create.mockImplementation(async () => ({ data: { message_id: `part-${++nextCard}` } }));
    const body = [...scheduledResultIntro('codex', 'Preserved preview'),
      { tag: 'markdown', content: Array.from({ length: 90 }, (_, i) => `<details>\n<summary>Evidence ${i}</summary>\nExact result ${i}\n</details>\n`).join('') }];
    expect(await handler.finalizeStreamingMessage('root', body, undefined, 'owner', undefined, 'Synthetic thread')).toBe(true);
    const cards = [...mockClient.im.message.patch.mock.calls, ...mockClient.im.message.create.mock.calls]
      .map(call => JSON.parse(call[0].data.content).body.elements).flat();
    for (let i = 0; i < 90; i++) {
      expect(cards.filter((e: any) => e.header?.title?.content === `Evidence ${i}`)).toHaveLength(1);
    }
    expect(cards.filter((e: any) => e.element_id === 'scheduled_result_task')).toHaveLength(1);
    expect(mockClient.im.message.create).toHaveBeenCalled();
  });

  it('patches dedicated schedule cards under a bounded payload and rejects negative API receipts', async () => {
    mockClient.im.message.patch.mockResolvedValue({ code: 0 });
    await handler.updateScheduleCard('schedule-card', [{ tag: 'markdown', content: 'Synthetic status' }], async () => true);
    expect(mockClient.im.message.patch).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: 'schedule-card' } }));
    expect(JSON.parse(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content).header)
      .toEqual({ template: 'purple', title: { tag: 'plain_text', content: '⏰ Scheduled Tasks' } });
    mockClient.im.message.patch.mockResolvedValue({ code: 1 });
    await expect(handler.updateScheduleCard('schedule-card', [], async () => true)).rejects.toThrow('update failed');
    mockClient.im.message.patch.mockClear();
    await expect(handler.updateScheduleCard('schedule-card', [{ content: 'x'.repeat(17 * 1024) }], async () => true)).rejects.toThrow('size budget');
    expect(mockClient.im.message.patch).not.toHaveBeenCalled();
  });

  it('stops split scheduled result delivery if the binding changes after the first patch', async () => {
    let owned = true;
    mockClient.im.message.patch.mockImplementationOnce(async () => { owned = false; return { code: 0 }; });
    const body = Array.from({ length: 200 }, () => ({ tag: 'markdown', content: 'Task result' }));
    const onDelivered = vi.fn();
    expect(await handler.finalizeStreamingMessage('schedule-card', body, undefined, 'owner', undefined,
      'Original', undefined, 'thread', undefined, undefined, true, { current: async () => owned, onDelivered })).toBe(false);
    expect(mockClient.im.message.patch).toHaveBeenCalledOnce();
    expect(mockClient.im.message.create).not.toHaveBeenCalled();
    expect(onDelivered).not.toHaveBeenCalled();
    await handler.updateScheduleCard('schedule-card', [], async () => owned);
    expect(mockClient.im.message.patch).toHaveBeenCalledOnce();
  });

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});

    // Create mock instances
    mockBindingManager = {
      verifyBindingCode: vi.fn(),
      redeemBindingCode: vi.fn(),
      consumeAgyConfirmation: vi.fn(),
      bindUser: vi.fn(),
      getUserBinding: vi.fn(),
      getUserDevices: vi.fn().mockResolvedValue([]),
      getCardThreadEpoch: vi.fn().mockReturnValue('binding'),
      getSelectionRevision: vi.fn().mockReturnValue(0),
      getThreadSelection: vi.fn().mockReturnValue({ status: 'none' }),
      switchActiveDevice: vi.fn(),
      getActiveDevice: vi.fn(),
      unbindDevice: vi.fn(),
      close: vi.fn()
    };

    mockConnectionHub = {
      getOnlineConnection: vi.fn(),
      getAuthenticatedRoute: vi.fn().mockReturnValue({ openId: 'owner', registrationId: 'authenticated-fixture' }),
      isDeviceOnline: vi.fn(),
      supportsQueueStarted: vi.fn().mockReturnValue(false),
      supportsAgyHumanRecovery: vi.fn().mockReturnValue(false),
      sendToDevice: vi.fn(),
      getConnectionStats: vi.fn()
    };

    mockClient = {
      im: {
        message: {
          create: vi.fn(),
          patch: vi.fn(),
          reply: vi.fn(),
          delete: vi.fn()
        },
        messageResource: {
          get: vi.fn()
        },
        image: {
          create: vi.fn()
        }
      }
    };

    // Mock constructors
    (BindingManager as any).mockImplementation(() => mockBindingManager);
    (ConnectionHub as any).mockImplementation(() => mockConnectionHub);
    (lark.Client as any).mockImplementation(() => mockClient);
    (lark.WSClient as any).mockImplementation(() => ({
      start: vi.fn().mockResolvedValue(undefined)
    }));
    (lark.EventDispatcher as any).mockImplementation(() => ({
      register: vi.fn().mockReturnThis()
    }));

    const queueRoute = { openId: 'ou_123', deviceId: 'device-1', threadId: 't1', queueId: 'q-1',
      epoch: 'binding', expiresAt: Date.now() + 60_000 };
    handler = new FeishuLongConnHandler({
      appId: 'test_app_id',
      appSecret: 'test_app_secret',
      store: { getUserBinding: () => ({ activeDeviceId: 'other-device' }), mayForwardUnclaimedHumanMessage: () => true, getCardThread: (id: string) => id === 'card-1' ? queueRoute : undefined } as any
    });

    handler.setConnectionHub(mockConnectionHub);
  });

  afterEach(() => {
    handler.workerContexts?.destroy();
    vi.clearAllMocks();
  });

  it('requires explicit file delivery receipts and uses separate stable message UUIDs', async () => {
    mockClient.im.message.create.mockResolvedValue({ code: 0, data: { message_id: 'task-card' } });
    expect(await handler.createOutputCard('owner', '{}', 'card-intent')).toBe('task-card');
    expect(mockClient.im.message.create).toHaveBeenLastCalledWith(expect.objectContaining({
      data: { receive_id: 'owner', msg_type: 'interactive', uuid: 'card-intent', content: '{}' },
    }));
    const transport = vi.mocked(lark.Client).mock.calls.at(-1)![0].httpInstance!;
    await transport.get('https://example.com/fixture');
    expect(lark.defaultHttpInstance.request).toHaveBeenLastCalledWith(expect.objectContaining({
      timeout: 6000, maxRedirects: 0, maxContentLength: 65536,
      signal: expect.objectContaining({ aborted: true }),
    }));
    mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'unconfirmed' } });
    await expect(handler.sendOutputFile('owner', '{"file_key":"key"}', 'send-intent')).rejects.toThrow('unknown');
    mockClient.im.message.create.mockResolvedValue({ code: 123 });
    await expect(handler.sendOutputFile('owner', '{}', 'send-intent')).rejects.toThrow('rejected');
    mockClient.im.message.patch.mockResolvedValue({ code: 123 });
    await expect(handler.patchOutputCard('task-card', '{}')).rejects.toThrow('rejected');
    mockClient.im.message.patch.mockResolvedValue({});
    await expect(handler.patchOutputCard('task-card', '{}')).rejects.toThrow('unknown');
    mockClient.im.message.patch.mockResolvedValue({ code: 0 });
    await expect(handler.patchOutputCard('task-card', '{}')).resolves.toBeUndefined();
  });

  it('uploads output bytes as a stream and closes it on success and unknown failure', async () => {
    const os = await import('os'), path = await import('path');
    const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'output-sdk-')));
    const filename = path.join(directory, 'report.bin'); await fs.writeFile(filename, 'synthetic-file-body');
    const streams: any[] = [];
    mockClient.im.file = { create: vi.fn(async ({ data }: any) => {
      streams.push(data.file); const chunks: Buffer[] = [];
      for await (const chunk of data.file) chunks.push(chunk);
      expect(Buffer.concat(chunks).toString()).toBe('synthetic-file-body'); return { file_key: 'uploaded-key' };
    }) };
    try {
      expect(await handler.uploadOutputFile(filename, 'report.bin')).toBe('uploaded-key');
      expect(streams[0].closed).toBe(true);
      mockClient.im.file.create.mockImplementation(async ({ data }: any) => {
        streams.push(data.file); throw Object.assign(new Error('private-credential-sentinel'), { config: { secret: 'private-credential-sentinel' } });
      });
      await expect(handler.uploadOutputFile(filename, 'report.bin')).rejects.toThrow('outcome unknown');
      expect(streams[1].closed).toBe(true);
      expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('private-credential-sentinel');
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
  });

  it('routes output callbacks by exact original card and reports only safe failures', async () => {
    handler.onOutputFileAction = vi.fn(async (owner, card, value: any) => {
      expect(owner).toBe('owner'); expect(card).toBe('entry'); expect(value.op).toBe('get'); return 'File retrieval accepted.';
    });
    expect(await handler.handleCardAction({ operator: { open_id: 'owner' }, context: { open_message_id: 'entry' },
      action: { value: { action: 'output_file', id: 'reference', op: 'get' } } })).toEqual({ toast: { type: 'info', content: 'File retrieval accepted.' } });
    handler.onOutputFileAction = vi.fn().mockRejectedValue(new Error('private-sentinel'));
    expect(JSON.stringify(await handler.handleCardAction({ operator: { open_id: 'owner' }, context: { open_message_id: 'entry' },
      action: { value: { action: 'output_file', id: 'reference', op: 'get' } } }))).not.toContain('private-sentinel');
  });

  it('round-trips legacy published Card 2 entry and Retry behaviors through the Feishu callback handler', async () => {
    const os = await import('os'), path = await import('path');
    const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'output-card-schema-')));
    let count = 0, connected = true;
    mockClient.im.message.create.mockImplementation(async () => ({ code: 0, data: { message_id: `output-card-${++count}` } }));
    mockClient.im.message.patch.mockResolvedValue({ code: 0 });
    const transfers = new OutputTransfers(directory, {
      session: () => connected ? { id: 'connection', openId: 'owner' } : undefined, owns: async () => true, send: vi.fn(),
      create: (owner, content, uuid) => handler.createOutputCard(owner, content, uuid),
      patch: (card, content) => handler.patchOutputCard(card, content), upload: vi.fn(), sendFile: vi.fn(),
    });
    handler.onOutputFileAction = (owner, card, action) => transfers.click(owner, card, action);
    const callback = (card: string, value: any, owner = 'owner') => handler.handleCardAction({
      operator: { open_id: owner }, context: { open_message_id: card }, action: { value },
    });
    const filename = 'report **draft** <at id=all>.md';
    const behavior = (content: string, label: string) => {
      const json = JSON.parse(content); expect(json.schema).toBe('2.0');
      expect(json.header.template).toBe(label === 'Get file' ? 'blue' : 'red');
      expect(json.body.elements[0]).toEqual({ tag: 'div', text: { tag: 'plain_text', content: filename } });
      for (const element of json.body.elements.filter((value: any) => value.tag === 'markdown')) {
        expect(element.content).not.toContain(filename);
        expect(element.content).not.toContain('<at');
      }
      const button = json.body.elements.find((element: any) => element.tag === 'button');
      expect(button).toMatchObject({ type: 'primary', text: { tag: 'plain_text', content: label }, behaviors: [{ type: 'callback' }] });
      expect(button).not.toHaveProperty('value');
      return button.behaviors[0].value;
    };
    try {
      await transfers.admitSource({ messageId: 'reply', deviceId: 'device', openId: 'owner', threadId: 'thread', epoch: 'epoch' });
      await transfers.offer('device', { id: 'a'.repeat(64), sha256: 'b'.repeat(64), messageId: 'reply', threadId: 'thread', taskId: 'task',
        generation: 0, name: filename, source: 'workspace', size: 8, expiresAt: Date.now() + 60_000 });
      await Promise.all([...(transfers as any).entryWork.values()]);
      const legacy = (transfers as any).state.references[0];
      const content = outputFileEntryCard(legacy.reference), uuid = 'synthetic-legacy-entry';
      legacy.card = { id: await handler.createOutputCard('owner', content, uuid), content, uuid, firstAt: Date.now(), state: 'known' };
      await (transfers as any).save();
      const get = behavior(mockClient.im.message.create.mock.calls[0][0].data.content, 'Get file');
      connected = false;
      expect(await callback('wrong-card', get)).toMatchObject({ toast: { content: 'This file is unavailable.' } });
      expect(await callback('output-card-1', get, 'other-owner')).toMatchObject({ toast: { content: 'This file is unavailable.' } });
      expect(await callback('output-card-1', get)).toMatchObject({ toast: { content: 'File retrieval accepted.' } });
      await transfers.tick();
      await Promise.all([...(transfers as any).presentations.values()]);
      const internal = transfers as any, job = internal.state.jobs[0], ref = internal.state.references[0];
      await internal.change(job, 'failed'); await internal.present(job, ref);
      const retry = behavior(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content, 'Retry');
      expect(await callback('output-card-1', retry)).toMatchObject({ toast: { content: 'This file is unavailable.' } });
      expect(await callback(job.card.id, retry)).toMatchObject({ toast: { content: 'Retry accepted.' } });
      expect(await callback(job.card.id, retry)).toMatchObject({ toast: { content: 'This file is unavailable.' } });
    } finally { await transfers.destroy(); await fs.rm(directory, { recursive: true, force: true }); }
  });

  it('measures the decorated wire content and installs a privacy-safe SDK logger', async () => {
    const decorate = vi.fn((content: string) => {
      const payload = JSON.parse(content);
      payload.body.elements.push({ tag: 'markdown', content: '\u00e9\ud83d\ude80 decoration-sentinel' });
      return JSON.stringify(payload);
    });
    (handler as any).workerContexts = { decorate, remember: vi.fn(), destroy: vi.fn() };
    mockClient.im.message.patch.mockResolvedValue({ code: 0 });
    expect(await handler.updateStreamingMessage('safe-card', [{ tag: 'markdown', content: 'prompt-sentinel' }], 'user')).toBe(true);
    const wire = mockClient.im.message.patch.mock.calls[0][0].data.content;
    expect(console.info).toHaveBeenCalledWith('[DeliveryDiagnostics]', expect.objectContaining({
      status: 'success', payload: expect.objectContaining({ utf8Bytes: Buffer.byteLength(wire), utf16Units: wire.length }),
    }));
    const logger = vi.mocked(lark.Client).mock.calls[0][0].logger!;
    const failure = { config: { headers: { Authorization: 'credential-sentinel' }, data: 'tool-command-sentinel' }, response: { status: 400,
      data: { code: 230099, msg: 'private-error-sentinel', error: { log_id: 'nested-trace' } } } };
    mockClient.im.message.patch.mockImplementationOnce(async () => { logger.error(failure); throw failure; });
    expect(await handler.updateStreamingMessage('safe-card', [{ tag: 'markdown', content: 'next-prompt-sentinel' }], 'user')).toBe(false);
    expect(console.info).toHaveBeenCalledWith('[DeliveryDiagnostics]', expect.objectContaining({ event: 'sdk_error', traceId: 'nested-trace' }));
    const logs = [console.info, console.error, console.warn, console.log].flatMap(log => vi.mocked(log).mock.calls);
    expect(JSON.stringify(logs)).not.toMatch(/prompt-sentinel|decoration-sentinel|credential-sentinel|private-error-sentinel|tool-command-sentinel/);
    vi.mocked(console.info).mockImplementation(() => { throw new Error('synthetic logger failure'); });
    expect(await handler.updateStreamingMessage('safe-card', [{ tag: 'markdown', content: 'next-prompt-sentinel' }], 'user')).toBe(true);
  });

  it('does not duplicate aggregated initial-card request failures in the outer catch', async () => {
    mockClient.im.message.create.mockRejectedValue({ response: { status: 400, data: { code: 230099, msg: 'ErrCode: 200800' } } });
    expect(await handler.sendStreamingStart('user', 'text', undefined, undefined, 'task')).toBeNull();
    expect(await handler.sendStreamingStart('user', 'text', undefined, undefined, 'task')).toBeNull();
    const events = vi.mocked(console.info).mock.calls.map(call => call[1] as any);
    expect(events.filter(e => e.event === 'card_delivery' && e.status === 'failure')).toHaveLength(1);
    expect(events.filter(e => e.event === 'card_create_failed' || e.event === 'card_preparation_failed')).toHaveLength(0);
  });

  it('diagnoses create and finalization separately without treating absent API codes as success', async () => {
    mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'created-card' } });
    expect(await handler.sendStreamingStart('user', 'text', undefined, undefined, 'task')).toBe('created-card');
    expect(console.info).toHaveBeenCalledWith('[DeliveryDiagnostics]', expect.objectContaining({ operation: 'create', status: 'unknown' }));
    mockClient.im.message.patch.mockResolvedValue({ code: 0 });
    expect(await handler.finalizeStreamingMessage('created-card', [{ tag: 'markdown', content: 'done' }], undefined, 'user')).toBe(true);
    expect(console.info).toHaveBeenCalledWith('[DeliveryDiagnostics]', expect.objectContaining({ operation: 'finalize', status: 'success' }));
  });

  it('drops remote shortcuts first and retains manager/source controls within reserved file-card limits', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'manager-card-budget-')));
    const inline = new InlineFileCards(path.join(root, 'journal'), { owns: async () => true, rows: () => [], patch: async () => {} });
    handler.inlineFiles = inline;
    handler.threadManager = { responseControls: (_owner: string, _device: string, source: () => any[]) => ({ token: 'adaptive', elements: [...source(), { tag: 'button', text: { tag: 'plain_text', content: 'Manage threads' }, behaviors: [{ type: 'callback', value: { action: 'thread_manager_open' } }] }] }), noteResponseDelivery: vi.fn(), bindResponse: vi.fn() } as any;
    let number = 0;
    const delivered = new Map<string, any[]>();
    mockClient.im.message.create.mockImplementation(async ({ data }) => {
      const id = `card-${++number}`; delivered.set(id, JSON.parse(data.content).body.elements); return { code: 0, data: { message_id: id } };
    });
    mockClient.im.message.patch.mockImplementation(async ({ path, data }) => {
      delivered.set(path.message_id, JSON.parse(data.content).body.elements); return { code: 0 };
    });
    mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'other-device' });
    handler.setOnResolveActiveThread(async () => ({ threadId: 'same-id', threadName: 'Other thread' }));
    try {
      const card = await handler.sendStreamingStart('owner', 'Working', undefined, undefined, 'request', undefined, 'source-device');
      await inline.admit({ rootId: card!, messageId: 'request', openId: 'owner', deviceId: 'source-device', epoch: 'binding', threadId: 'same-id' });
      const body = Array.from({ length: 160 }, (_, i) => ({ tag: 'markdown', content: `Body ${i}` }));
      const threads = Array.from({ length: 10 }, (_, i) => ({ id: i ? `thread-${i}` : 'same-id', name: i ? `Thread ${i}` : 'default', status: 'idle' as const }));
      expect(await handler.finalizeStreamingMessage(card!, body, undefined, 'owner', undefined, 'Original', threads, 'same-id')).toBe(true);
      const pages = [...delivered.values()];
      expect(pages).toHaveLength(2);
      expect((handler as any).countTaggedNodes(pages[0], true)).toBeGreaterThan(140);
      expect((handler as any).countTaggedNodes(pages[0], true)).toBeLessThanOrEqual(180);
      expect((handler as any).countTaggedNodes(pages[1], true)).toBeLessThanOrEqual(140);
      const wire = JSON.stringify(pages);
      expect(wire).toContain('thread_manager_open'); expect(wire).not.toContain('thread_remote');
      expect(wire).toContain('assistant_threads'); expect(wire).not.toContain('✓');
      for (const item of body) expect(pages.flat().filter(e => e.content === item.content)).toHaveLength(1);
    } finally { await inline.destroy(); await fs.rm(root, { recursive: true, force: true }); }
  });

  // Exercise the real adaptive controller and delivery path; only external transports/storage are synthetic.
  function adaptiveFixture(online = 3) {
    const devices = Array.from({ length: online + 1 }, (_, i) => ({ deviceId: `device-${i}`, deviceName: `Computer ${i}`, boundAt: 1 }));
    const lifetime = (deviceId: string) => ({ openId: 'owner', deviceId, epoch: 'binding', boundAt: 1 });
    const threads = Array.from({ length: 10 }, (_, i) => ({ id: `thread-${i}`, name: i ? `Project ${i}` : 'default', status: 'idle' as const }));
    const binding = { activeDeviceId: 'device-0', devices };
    const store = { getUserBinding: () => binding, getBindingLifetime: (_: string, id: string) => lifetime(id),
      getCardThread: () => ({ ...lifetime('device-0'), threadId: 'thread-0', expiresAt: Date.now() + 60000 }) };
    (handler as any).store = store;
    handler.deviceLabel = (_owner, device) => device;
    mockBindingManager.getThreadSelection.mockReturnValue({ status: 'none' });
    const notify = vi.fn(async () => {});
    const manager = new UnifiedThreadManager({ store, bindings: mockBindingManager,
      selections: { observeCatalog: async () => {} }, display: { label: (_: string, id: string) => id, get: () => undefined, available: false },
      catalog: { available: true, view: () => ({ state: 'complete', stale: false, threads }), begin: () => undefined },
      hub: { getRegisteredConnection: (id: string) => devices.slice(0, online).some(d => d.deviceId === id) ? { deviceId: id } : undefined,
        isBoundConnectionCurrent: () => true, sendToDevice: async () => false }, notify,
      create: async () => 'manager-card', patch: (card, elements) => handler.updateApprovalCard(card, elements),
    } as any);
    handler.threadManager = manager;
    mockClient.im.message.patch.mockResolvedValue({ code: 0 });
    let sequence = 0;
    mockClient.im.message.create.mockImplementation(async () => ({ code: 0, data: { message_id: `continued-${++sequence}` } }));
    const offer = (op: string) => {
      const card: any = [...(manager as any).responses.values(), ...(manager as any).cards.values()].at(-1);
      const [id] = [...card.offers].find(([, item]: any) => item.op === op)! as any;
      return { operator: { open_id: 'owner' }, context: { open_message_id: card.cardId },
        action: { value: { action: 'thread_manager', token: card.token, op: id } } };
    };
    return { manager, threads, notify, binding, offer };
  }

  it('retains the source controls and opener when adaptive admission has no room', async () => {
    const { manager, threads } = adaptiveFixture(2);
    vi.spyOn(manager, 'responseControls').mockReturnValue(undefined);
    try {
      expect(await handler.finalizeStreamingMessage('fallback-source', [], undefined, 'owner', undefined, 'default', threads, 'thread-0')).toBe(true);
      const wire = mockClient.im.message.patch.mock.calls.at(-1)[0].data.content;
      expect(wire).toContain('switch_thread');
      expect(wire).toContain('new_thread');
      expect(wire).toContain('thread_manager_open');
      expect(manager.hasResponse('fallback-source')).toBe(false);
    } finally { await manager.stop(); }
  });

  it('uses identical thread rows for source, remote reply groups and the manager overview', async () => {
    const { manager, threads, binding } = adaptiveFixture(2);
    const summaries = [
      { id: 'default', name: 'default', workspaceName: 'Workshop', backend: 'codex', status: 'idle' },
      { id: 'ten', name: 'thread-10', workspaceName: 'Workshop', backend: 'codex', status: 'idle' },
      { id: 'custom', name: 'Review', workspaceName: 'Studio', backend: 'agy', status: 'idle' },
      { id: 'two', name: 'thread-2', workspaceName: 'Studio', backend: 'claude', status: 'idle' },
    ];
    threads.splice(0, threads.length, ...summaries as any);
    binding.activeDeviceId = 'device-1';
    mockBindingManager.getThreadSelection.mockReturnValue({ status: 'valid', threadId: 'two' });
    const rows = (elements: any[]) => elements.filter(element => element.tag === 'column_set');
    const buttons = (elements: any[]) => rows(elements).flatMap(row => row.columns.flatMap((column: any) => column.elements));
    const presentation = (controls: any[]) => controls.map(({ text, type, disabled }) => ({ text, type, disabled }));
    const expected = (handler as any).createThreadSwitchElements(summaries, 'two', undefined, [], false);
    const expectedButtons = buttons(expected);
    expect(expectedButtons.map(button => button.text.content)).toEqual([
      'default · Workshop · Codex', '✓ 2 · Studio · Claude', 'Review · Studio · AGY', '10 · Workshop · Codex', '+ New',
    ]);
    try {
      const response = manager.responseControls('owner', 'device-0', () => [])!;
      await manager.open('owner');
      const overview: any = [...(manager as any).cards.values()][0];
      const overviewElements = await (manager as any).render(overview);
      for (const [card, elements] of [[(manager as any).responses.get(response.token), response.elements], [overview, overviewElements]]) {
        expect(elements.some((element: any) => element.tag === 'button')).toBe(false);
        const remoteButtons = buttons(elements).filter(button => {
          const offer = card.offers.get(button.behaviors[0].value.op);
          return offer?.binding?.deviceId === 'device-1' && ['select', 'new'].includes(offer.op);
        });
        expect(presentation(remoteButtons)).toEqual(presentation(expectedButtons));
        for (const [index, control] of remoteButtons.entries()) {
          const value = control.behaviors[0].value;
          expect(value.action).toBe('thread_manager');
          expect(value).not.toHaveProperty('threadId');
          const offer = card.offers.get(value.op);
          expect(offer.binding.deviceId).toBe('device-1');
          if (index < 4) expect(offer.threadId).toBe(expectedButtons[index].behaviors[0].value.threadId);
        }
        const threadRows = rows(elements).filter(row => row.columns.some((column: any) => remoteButtons.includes(column.elements[0])));
        expect(threadRows.map(row => row.columns.length)).toEqual([3, 2]);
        expect(threadRows.at(-1).columns.at(-1).elements[0].text.content).toBe('+ New');
        for (const row of rows(elements)) {
          expect(row.flex_mode).toBe('stretch');
          expect(row.columns.length).toBeLessThanOrEqual(3);
          expect(row.columns.every((column: any) => column.width === 'auto')).toBe(true);
        }
        const refreshRow = rows(elements).find(row => row.columns.some((column: any) => column.elements[0].text.content === 'Refresh threads'));
        if (card.response) {
          expect(refreshRow).toBeUndefined();
          expect([...card.offers.values()].some((offer: any) => ['refresh', 'detail'].includes(offer.op))).toBe(false);
          expect(buttons(elements).filter(button => button.text.content === 'Manage threads')).toHaveLength(1);
        } else {
          expect(refreshRow.columns.map((column: any) => column.elements[0].text.content)).toEqual(['Refresh threads', 'Threads & device']);
        }
        expect(JSON.stringify(elements)).not.toContain('Inventory received:');
      }
    } finally { await manager.stop(); }
  });

  it('keeps packed controls interactive with inline files, worker decoration and a large multibyte result', async () => {
    const { manager, threads, notify } = adaptiveFixture(2);
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'packed-file-worker-')));
    const delivered = new Map<string, string>();
    let sequence = 0;
    mockClient.im.message.patch.mockImplementation(async ({ path: target, data }) => {
      delivered.set(target.message_id, data.content); return { code: 0 };
    });
    mockClient.im.message.create.mockImplementation(async ({ data }) => {
      const id = `packed-${++sequence}`; delivered.set(id, data.content); return { code: 0, data: { message_id: id } };
    });
    const inline = new InlineFileCards(path.join(root, 'journal'), { owns: async () => true,
      rows: identity => [{ ...identity, id: 'file', name: 'result.txt', generation: 1, status: 'ready', op: 'get' as const, size: 1, expiresAt: Date.now() + 60000 }],
      patch: async (id, content) => { delivered.set(id, content); } });
    handler.inlineFiles = inline;
    const send = vi.fn(async () => true);
    const workers = new WorkerContextCards({ ownsDevice: async () => true, available: () => true, send,
      refresh: (card, root) => handler.refreshWorkerContextCard(card, root) });
    handler.workerContexts = workers;
    const workerId = workers.register({ openId: 'owner', deviceId: 'device-0', threadId: 'thread-0', laneId: 'lane', generation: 0 })!;
    const content = '\u{1f680}'.repeat(720000);
    try {
      await inline.admit({ rootId: 'packed-root', messageId: 'request', openId: 'owner', deviceId: 'device-0', epoch: 'binding', threadId: 'thread-0' });
      expect(await handler.finalizeStreamingMessage('packed-root', [{ tag: 'markdown', content }, workerContextControl(workerId)],
        undefined, 'owner', undefined, 'default', threads, 'thread-0')).toBe(true);
      const card: any = [...(manager as any).responses.values()][0];
      expect(delivered.size).toBeGreaterThan(1);
      await manager.refreshResponse(card.cardId);
      expect(manager.hasResponse(card.cardId)).toBe(true); expect(notify).not.toHaveBeenCalled();
      const last = JSON.parse(delivered.get(card.cardId)!).body.elements;
      expect(JSON.stringify(last)).toContain('assistant_threads');
      expect(JSON.stringify(last)).toContain('thread_manager_open');
      expect(JSON.stringify(last)).toContain('result.txt');
      expect(JSON.stringify(last)).toContain(workerId);
      const controls = last.filter((element: any) => element.tag === 'column_set');
      expect(controls.length).toBeGreaterThan(0);
      const rendered = controls.flatMap((row: any) => row.columns.flatMap((column: any) => column.elements))
        .map((button: any) => button.behaviors?.[0]?.value).filter((value: any) => value?.action === 'thread_manager');
      expect(new Set(rendered.map((value: any) => value.op))).toEqual(new Set(card.offers.keys()));
      for (const [id, wire] of delivered) {
        const elements = JSON.parse(wire).body.elements;
        expect(Buffer.byteLength(wire)).toBeLessThanOrEqual(2_900_000);
        expect((handler as any).countTaggedNodes(elements, true)).toBeLessThanOrEqual(180);
        if (id === card.cardId) expect((handler as any).countTaggedNodes(elements.filter((element: any) => element.element_id !== 'output_files_inline'), true)).toBeLessThanOrEqual(140);
        else expect(wire).not.toContain('output_files_inline');
      }
      const body = [...delivered.values()].flatMap(wire => JSON.parse(wire).body.elements)
        .filter((element: any) => element.content?.startsWith('\u{1f680}')).map((element: any) => element.content).join('');
      expect(body === content).toBe(true);
      await workers.click('owner', workerId, card.cardId);
      expect(send).toHaveBeenCalledOnce();
      await workers.resolve('device-0', { messageId: send.mock.calls[0][1].messageId, success: true });
      await manager.refreshResponse(card.cardId);
      expect(delivered.get(card.cardId)).toContain('Context cleared');
    } finally { await manager.stop(); await inline.destroy(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it.each([165, 168, 169, 177, 180])('keeps %i-node delivered adaptive cards usable at the actual boundary', async nodes => {
    const { manager, threads, notify } = adaptiveFixture(1);
    try {
      // Measure the actual decorated/control footprint, then place the body exactly at the boundary.
      expect(await handler.finalizeStreamingMessage('measure', [], undefined, 'owner', undefined, 'default', threads, 'thread-0')).toBe(true);
      const first = JSON.parse(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content);
      const overhead = (handler as any).countTaggedNodes(first, true);
      mockClient.im.message.patch.mockClear();
      const body = Array.from({ length: nodes - overhead }, (_, i) => ({ tag: 'markdown', content: `Boundary ${i}` }));
      expect(await handler.finalizeStreamingMessage('boundary', body, undefined, 'owner', undefined, 'default', threads, 'thread-0')).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledOnce();
      const delivered = JSON.parse(mockClient.im.message.patch.mock.calls[0][0].data.content);
      expect((handler as any).countTaggedNodes(delivered, true)).toBe(nodes);
      expect(manager.hasResponse('boundary')).toBe(true);
      await manager.refreshResponse('boundary');
      expect(manager.hasResponse('boundary')).toBe(true); expect(notify).not.toHaveBeenCalled();
      const updated = JSON.parse(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content);
      expect(updated.header).toEqual(delivered.header);
      expect((handler as any).countTaggedNodes(updated, true)).toBeLessThanOrEqual(180);
      expect(JSON.stringify(updated)).toContain('assistant_threads');
    } finally { await manager.stop(); }
  });

  it.each([165, 168, 169, 177, 180])('splits a %i-node base before inline files and recalibrates its last adaptive card', async nodes => {
    const { manager, threads, notify } = adaptiveFixture(1);
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'adaptive-file-boundary-')));
    const delivered = new Map<string, string>();
    const patch = async ({ path: target, data }: any) => { delivered.set(target.message_id, data.content); return { code: 0 }; };
    const inline = new InlineFileCards(path.join(root, 'journal'), { owns: async () => true,
      rows: identity => [{ ...identity, id: 'file', name: 'result.txt', generation: 1, status: 'ready', op: 'get' as const, size: 1, expiresAt: Date.now() + 60000 }],
      patch: async (cardId, content) => { await patch({ path: { message_id: cardId }, data: { content } }); } });
    try {
      await handler.finalizeStreamingMessage('measure-file', [], undefined, 'owner', undefined, 'default', threads, 'thread-0');
      const overhead = (handler as any).countTaggedNodes(JSON.parse(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content).body.elements, true);
      handler.inlineFiles = inline;
      await inline.admit({ rootId: 'file-boundary', messageId: 'request', openId: 'owner', deviceId: 'device-0', epoch: 'binding', threadId: 'thread-0' });
      mockClient.im.message.patch.mockImplementation(patch);
      mockClient.im.message.create.mockImplementation(async ({ data }) => { delivered.set('file-last', data.content); return { code: 0, data: { message_id: 'file-last' } }; });
      const body = Array.from({ length: nodes - overhead }, (_, i) => ({ tag: 'markdown', content: `File boundary ${i}` }));
      expect(await handler.finalizeStreamingMessage('file-boundary', body, undefined, 'owner', undefined, 'default', threads, 'thread-0')).toBe(true);
      expect(delivered.size).toBe(2); expect(manager.hasResponse('file-last')).toBe(true);
      await manager.refreshResponse('file-last');
      expect(manager.hasResponse('file-last')).toBe(true); expect(notify).not.toHaveBeenCalled();
      for (const [id, content] of delivered) {
        const elements = JSON.parse(content).body.elements;
        expect((handler as any).countTaggedNodes(elements, true)).toBeLessThanOrEqual(180);
        if (id === 'file-last') expect((handler as any).countTaggedNodes(elements.filter(e => e.element_id !== 'output_files_inline'), true)).toBeLessThanOrEqual(140);
        else expect(content).not.toContain('output_files_inline');
      }
      const last = delivered.get('file-last')!;
      expect(last).toContain('assistant_threads'); expect(last).toContain('output_files_inline'); expect(last).toContain('result.txt');
      const all = [...delivered.values()].flatMap(content => JSON.parse(content).body.elements);
      for (const element of body) expect(all.filter(e => e.content === element.content)).toHaveLength(1);
    } finally { await manager.stop(); await inline.destroy(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it.each(['pending', 'cleared', 'failed'])('preserves worker %s status and attribution through real adaptive patches', async status => {
    const { manager, threads } = adaptiveFixture();
    const send = vi.fn(async () => true);
    const cards = new WorkerContextCards({ ownsDevice: async () => true, available: () => true, send,
      deviceLabel: () => 'Source workstation', refresh: (card, root) => handler.refreshWorkerContextCard(card, root) });
    handler.workerContexts = cards;
    const id = cards.register({ openId: 'owner', deviceId: 'device-0', threadId: 'thread-0', laneId: 'lane', generation: 0 })!;
    try {
      expect(await handler.finalizeStreamingMessage('worker', [workerContextControl(id)], undefined, 'owner', undefined, 'default', threads, 'thread-0')).toBe(true);
      await Promise.resolve(); expect(mockClient.im.message.patch).toHaveBeenCalledOnce();
      await cards.click('owner', id, 'worker');
      if (status !== 'pending') await cards.resolve('device-0', { messageId: send.mock.calls[0][1].messageId,
        success: status === 'cleared', error: 'The Worker context has changed. Use the latest Worker card.' });
      await manager.refreshResponse('worker');
      const content = mockClient.im.message.patch.mock.calls.at(-1)[0].data.content;
      expect(content).toContain('Source workstation');
      expect(content).toContain(status === 'pending' ? 'Clearing context...' : status === 'cleared' ? 'Context cleared' : 'The Worker context has changed. Use the latest Worker card.');
      if (status === 'pending') await cards.resolve('device-0', { messageId: send.mock.calls[0][1].messageId, success: true });
    } finally { await manager.stop(); }
  });

  it.each(['expand', 'offline', 'refresh', 'detail'].flatMap(op => [false, true].map(failed => ({ op, failed })) ))(
    'delivers one eventual handler outcome for slow $op (failed: $failed)', async ({ op, failed }) => {
      const { manager, threads, notify, binding, offer } = adaptiveFixture();
      try {
        if (op === 'detail' || op === 'refresh') { await manager.open('owner'); await vi.waitFor(() => expect(mockClient.im.message.patch).toHaveBeenCalled()); }
        else await handler.finalizeStreamingMessage('navigation', [], undefined, 'owner', undefined, 'default', threads, 'thread-0');
        // Refresh remains available on an expanded remote group in the full manager.
        if (op === 'refresh') await handler.handleCardAction(offer('expand'));
        await Promise.resolve();
        let settle!: () => void;
        mockClient.im.message.patch.mockImplementationOnce(() => new Promise((resolve, reject) => {
          settle = () => failed ? reject(new Error('Synthetic navigation failure')) : resolve({ code: 0 });
        }));
        const event = offer(op), before = JSON.stringify(binding);
        vi.useFakeTimers();
        const result = handler.handleCardAction(event);
        await vi.advanceTimersByTimeAsync(1100);
        expect((await result).toast.content).toContain('pending');
        settle();
        await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
        expect(notify.mock.calls[0][1]).toContain(failed ? 'Synthetic navigation failure' : 'refreshed');
        expect(JSON.stringify(binding)).toBe(before);
      } finally { vi.useRealTimers(); await manager.stop(); }
    });

  it('coalesces duplicate slow New callbacks through the actual handler and emits one outcome', async () => {
    const { manager, threads, notify, offer } = adaptiveFixture(2);
    const command = vi.fn();
    (manager as any).deps.command = command;
    (manager as any).deps.selections = { beginIntent: () => ({}), isCurrent: () => true };
    vi.spyOn(manager, 'inventory').mockResolvedValue(threads.slice(0, 2));
    let release!: () => void;
    command.mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
    try {
      await handler.finalizeStreamingMessage('duplicate', [], undefined, 'owner', undefined, 'default', threads, 'thread-0');
      await manager.refreshResponse('duplicate');
      const event = offer('new');
      vi.useFakeTimers();
      const first = handler.handleCardAction(event), second = handler.handleCardAction(event);
      await vi.advanceTimersByTimeAsync(1100);
      expect((await first).toast.content).toContain('pending'); expect((await second).toast.content).toContain('pending');
      expect(command).toHaveBeenCalledOnce();
      release(); await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
      expect(notify.mock.calls[0][1]).toContain('Creating a thread on device-1');
    } finally { vi.useRealTimers(); await manager.stop(); }
  });

  it.each(['/thread', '/THREAD LIST', ' /Thread   List '])('reports create failure for the top-level %s manager entry', async command => {
    const { manager } = adaptiveFixture();
    (manager as any).deps.create = async () => null;
    const reply = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
    try {
      await (handler as any).handleCommand('owner', 'request', command, undefined, undefined, undefined, true);
      expect(reply).toHaveBeenCalledWith('request', 'Could not open thread controls. Retry /thread.');
      expect(mockConnectionHub.sendToDevice).not.toHaveBeenCalled();
    } finally { await manager.stop(); }
  });

  it.each(['Unknown device selector. Reopen /thread.', 'Device aliases require 1–48 plain characters.', 'Alias was not saved. Reopen /thread.'])(
    'preserves actionable alias failure: %s', async message => {
      mockBindingManager.getUserBinding.mockResolvedValue({ activeDeviceId: 'device', devices: [] });
      handler.onAliasCommand = vi.fn(async () => { throw new Error(message); });
      const reply = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
      await (handler as any).handleCommand('owner', 'alias-request', '/device alias stable-selector Desk', undefined, undefined, undefined, true);
      expect(reply).toHaveBeenCalledWith('alias-request', message);
    });

  it('distinguishes alias clearing and malformed alias syntax from a generic device error', async () => {
    mockBindingManager.getUserBinding.mockResolvedValue({ activeDeviceId: 'device', devices: [] });
    handler.onAliasCommand = vi.fn(async () => {});
    const reply = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
    await (handler as any).handleCommand('owner', 'alias-request', '/device alias-clear stable-selector', undefined, undefined, undefined, true);
    expect(handler.onAliasCommand).toHaveBeenCalledWith('owner', 'stable-selector', null);
    expect(reply).toHaveBeenLastCalledWith('alias-request', 'Device alias cleared.');
    await (handler as any).handleCommand('owner', 'alias-request', '/device alias', undefined, undefined, undefined, true);
    expect(reply).toHaveBeenLastCalledWith('alias-request', expect.stringContaining('Use /device alias'));
    await (handler as any).handleCommand('owner', 'alias-request', '/device alias stable-selector bad\u202elabel', undefined, undefined, undefined, true);
    expect(reply).toHaveBeenLastCalledWith('alias-request', expect.stringContaining('control or direction'));
  });

  it.each(['table', 'markdown', 'unknown'])('retains adaptive delivery diagnostics and %s fallback semantics', async mode => {
    const { manager, threads } = adaptiveFixture();
    try {
      await handler.finalizeStreamingMessage('fallback', [{ tag: 'markdown', content: '**Result**' }], undefined, 'owner', undefined, 'default', threads, 'thread-0');
      const deliver = vi.spyOn((handler as any).cardDiagnostics, 'deliver');
      if (mode === 'unknown') mockClient.im.message.patch.mockResolvedValueOnce({});
      else mockClient.im.message.patch.mockRejectedValueOnce({ response: { data: { code: 230099,
        msg: mode === 'table' ? 'Failed to create card content, ext=ErrCode: 11310; ErrMsg: card table number over limit; ErrorValue: table;'
          : 'Failed to create card content, ext=ErrCode: 11311; ErrPath: ROOT -> body -> elements -> [7](tag: markdown); ErrMsg: markdown content parse error; ErrorValue: markdown;' } } });
      mockClient.im.message.patch.mockClear();
      if (mode === 'unknown') {
        await expect(manager.refreshResponse('fallback')).rejects.toThrow('not confirmed');
        expect(manager.hasResponse('fallback')).toBe(false);
      } else {
        await manager.refreshResponse('fallback');
        expect(mockClient.im.message.patch).toHaveBeenCalledTimes(2);
        expect(manager.hasResponse('fallback')).toBe(true);
        expect(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content).toContain('Result');
      }
      expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ operation: 'controls' }), expect.any(String), expect.any(Function));
    } finally { await manager.stop(); }
  });

  it.each([-1, 0, 1])('packs complete multibyte UTF-8 bodies at limit %+i without losing text', delta => {
    const content = '\u4e2d\u{1f680}';
    const markdown = { tag: 'markdown', content: '' };
    const overhead = Buffer.byteLength(JSON.stringify({ schema: '2.0', body: { elements: [markdown] } }));
    const available = 2900000 + delta - overhead;
    markdown.content = content.repeat(Math.floor(available / Buffer.byteLength(content))) + 'x'.repeat(available % Buffer.byteLength(content));
    const chunks = (handler as any).splitElementsIntoChunks([markdown]);
    expect(chunks.length).toBe(delta <= 0 ? 1 : 2);
    const output = chunks.flat().filter((e: any) => !e.content.includes('Continued')).map((e: any) => e.content).join('');
    expect(output === markdown.content).toBe(true);
    for (const elements of chunks) expect(Buffer.byteLength(JSON.stringify({ schema: '2.0', body: { elements } }))).toBeLessThanOrEqual(2900000);
  });

  it('delivers oversized individual multibyte Markdown with repeated source headers and intact trailing controls', async () => {
    mockClient.im.message.patch.mockResolvedValue({ code: 0 });
    mockClient.im.message.create.mockResolvedValue({ code: 0, data: { message_id: 'continued' } });
    const content = '\u4e2d\u{1f680}'.repeat(450000);
    const header = [{ tag: 'markdown', content: 'Source / Project' }];
    const controls = [{ tag: 'hr', element_id: 'assistant_threads' }, { tag: 'markdown', content: 'Source controls' }];
    expect(await (handler as any).deliverStreamingMessage('large', [...header, { tag: 'markdown', content }, ...controls], 'owner',
      header, { trailingElements: controls, keepCompletionWithBody: true, reserveFiles: false })).toHaveLength(2);
    const payloads = [...mockClient.im.message.patch.mock.calls, ...mockClient.im.message.create.mock.calls].map(([request]) => request.data.content);
    expect(payloads).toHaveLength(2);
    for (const payload of payloads) { expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(2900000); expect(payload).toContain('Source / Project'); }
    const elements = payloads.flatMap(payload => JSON.parse(payload).body.elements);
    expect(elements.filter(e => e.content && !e.content.includes('Continued') && e.content !== 'Source / Project' && e.content !== 'Source controls').map(e => e.content).join('') === content).toBe(true);
    expect(elements.filter(e => e.element_id === 'assistant_threads')).toHaveLength(1);
    expect(JSON.parse(payloads.at(-1)!).body.elements.slice(-2)).toEqual(controls);
  });

  it.each([1, 2, 3, 7])('budgets actual adaptive controls for %i devices with ten threads and long file-bearing output', async count => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'adaptive-output-')));
    const inline = new InlineFileCards(path.join(root, 'journal'), { owns: async () => true,
      rows: identity => Array.from({ length: 16 }, (_, i) => ({ ...identity, id: `file-${i}`, name: `result-${i}.txt`,
        generation: 1, status: 'ready', op: 'get' as const, size: 1024, expiresAt: Date.now() + 60000 })),
      patch: async (cardId, content) => { await mockClient.im.message.patch({ path: { message_id: cardId }, data: { content } }); } });
    handler.inlineFiles = inline;
    const devices = Array.from({ length: count }, (_, i) => ({ deviceId: `device-${i}`, deviceName: `Computer ${i}`, boundAt: 1 }));
    const lifetime = (deviceId: string) => ({ openId: 'owner', deviceId, epoch: 'binding', boundAt: 1 });
    const threads = (deviceId: string) => Array.from({ length: 10 }, (_, i) => ({ id: `${deviceId}-${i}`, name: i ? `${deviceId} project ${i}` : 'default', status: 'idle' as const }));
    const binding = { activeDeviceId: 'device-0', devices };
    const state = { getUserBinding: () => binding, getBindingLifetime: (_: string, id: string) => lifetime(id),
      getCardThread: () => ({ ...lifetime('device-0'), threadId: 'device-0-0', expiresAt: Date.now() + 60000 }) };
    (handler as any).store = state;
    mockBindingManager.getActiveDevice.mockResolvedValue(devices[0]);
    mockBindingManager.getThreadSelection.mockReturnValue({ status: 'none' });
    handler.deviceLabel = (_owner, device) => device;
    const manager = new UnifiedThreadManager({ store: state, bindings: mockBindingManager,
      selections: { observeCatalog: async () => {} },
      display: { label: (_: string, id: string) => id, get: () => undefined, available: false },
      catalog: { available: true, view: (_: string, id: string) => ({ state: 'complete', stale: false, threads: threads(id) }),
        begin: () => undefined },
      hub: { getRegisteredConnection: (id: string) => ({ deviceId: id }), isBoundConnectionCurrent: () => true,
        sendToDevice: async () => false },
      notify: async () => {}, create: async () => 'manager', patch: async () => {},
    } as any);
    handler.threadManager = manager;
    let number = 0; const delivered = new Map<string, any[]>();
    mockClient.im.message.create.mockImplementation(async ({ data }) => {
      const id = `output-${++number}`; delivered.set(id, JSON.parse(data.content).body.elements);
      return { code: 0, data: { message_id: id } };
    });
    mockClient.im.message.patch.mockImplementation(async ({ path: target, data }) => {
      delivered.set(target.message_id, JSON.parse(data.content).body.elements); return { code: 0 };
    });
    try {
      const card = await handler.sendStreamingStart('owner', 'Working', undefined, undefined, 'request', undefined, 'device-0');
      await inline.admit({ rootId: card!, messageId: 'request', openId: 'owner', deviceId: 'device-0', epoch: 'binding', threadId: 'device-0-0' });
      const body = Array.from({ length: 130 }, (_, i) => ({ tag: 'markdown', content: `Result ${i}: ` + 'x'.repeat(1200) }));
      expect(await handler.finalizeStreamingMessage(card!, body, undefined, 'owner', undefined, 'default', threads('device-0'), 'device-0-0')).toBe(true);
      await vi.waitFor(() => expect(mockClient.im.message.patch).toHaveBeenCalled());
      for (const [id, elements] of delivered) {
        if (id === [...delivered.keys()].at(-1)) expect((handler as any).countTaggedNodes(elements.filter(e => e.element_id !== 'output_files_inline'), true)).toBeLessThanOrEqual(140);
        else expect(JSON.stringify(elements)).not.toContain('output_files_inline');
        expect((handler as any).countTaggedNodes(elements, true)).toBeLessThanOrEqual(180);
        expect(Buffer.byteLength(JSON.stringify(elements))).toBeLessThan(2800000);
      }
      const payload = JSON.stringify([...delivered.values()]);
      expect(payload).toContain('assistant_threads'); expect(payload).toContain('thread_manager_open');
      // Tight output defers remote detail, but never removes access to it or any result paragraph.
      for (const item of body) expect([...delivered.values()].flat().filter(e => e.content === item.content)).toHaveLength(1);
      const fileCard = [...delivered].find(([, elements]) => elements.some(e => e.element_id === 'output_files_inline'))!;
      expect(fileCard).toBeDefined();
      await manager.refreshResponse(fileCard[0]);
      expect(manager.hasResponse(fileCard[0])).toBe(true);
      const seen = new Set<string>();
      for (let page = 0; page < 16; page++) {
        const elements = delivered.get(fileCard[0])!;
        expect((handler as any).countTaggedNodes(elements, true)).toBeLessThanOrEqual(180);
        const panel = elements.find(e => e.element_id === 'output_files_inline');
        for (const row of panel.elements) if (row.behaviors?.[0]?.value.action === 'output_file') seen.add(row.behaviors[0].value.id);
        const next = panel.elements.find((e: any) => e.text?.content === 'Next');
        if (!next) break;
        await inline.page('owner', fileCard[0], next.behaviors[0].value);
      }
      expect(seen.size).toBe(16);
      expect(state.getUserBinding()).toEqual(binding);
    } finally { await manager.stop(); await inline.destroy(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it('escapes thread and directory markup and keeps immutable device labels on patches', async () => {
    handler.deviceLabel = () => 'Laptop <demo>';
    mockClient.im.message.create.mockResolvedValue({ code: 0, data: { message_id: 'escaped-card' } });
    mockClient.im.message.patch.mockResolvedValue({ code: 0 });
    await handler.sendStreamingStart('owner', 'Working', '**thread**', '<at id=all>directory</at>', 'request', undefined, 'device');
    await handler.updateStreamingMessage('escaped-card', [{ tag: 'markdown', content: 'Output' }], 'owner');
    const wire = JSON.stringify(mockClient.im.message.patch.mock.calls);
    expect(wire).toContain('Laptop &lt;demo&gt;'); expect(wire).not.toContain('<at id=all>');
    expect(wire).not.toContain('****thread****');
  });

  describe('sendMessage', () => {
    it('captures a queued file destination before waiting for the previous upload', async () => {
      let activeDevice = 'device-a';
      let release!: () => void;
      handler.onFileMessage = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }))
        .mockResolvedValue(undefined);
      mockBindingManager.getActiveDevice.mockImplementation(async () => ({ deviceId: activeDevice }));
      mockBindingManager.getUserDevices.mockResolvedValue([{ deviceId: 'device-a' }, { deviceId: 'device-b' }]);
      handler.setOnResolveActiveThread(async (_openId, deviceId) => {
        const threadId = deviceId === 'device-a' ? 'thread-a' : 'thread-b';
        return { threadId, threadName: threadId };
      });
      const event = (id: string) => ({ sender: { sender_id: { open_id: 'owner' } }, message: {
        message_type: 'file', message_id: id, content: JSON.stringify({ file_key: 'key', file_name: 'report.txt' }),
      } });
      const first = (handler as any).handleMessageEvent(event('first_file'));
      await vi.waitFor(() => expect(handler.onFileMessage).toHaveBeenCalledOnce());
      const second = (handler as any).handleMessageEvent(event('second_file'));
      await Promise.resolve();
      await Promise.resolve();
      activeDevice = 'device-b';
      release();
      await Promise.all([first, second]);
      expect(handler.onFileMessage).toHaveBeenCalledTimes(2);
      expect(vi.mocked(handler.onFileMessage!).mock.calls[1][0]).toMatchObject({ deviceId: 'device-a', threadId: 'thread-a' });
    });

    it('rejects a queued file invalidated by a later device-switch intent', async () => {
      let revision = 0;
      let release!: () => void;
      const capture = vi.fn((openId: string, deviceId: string) => ({ openId, deviceId, revision, epoch: 'binding' }));
      handler.setOnCaptureSelection(capture);
      handler.setOnValidateSelection(fence => fence.revision === revision);
      handler.setOnResolveActiveThread(async () => ({ threadId: 'thread-a', threadName: 'A' }));
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'device-a' });
      mockBindingManager.getUserDevices.mockResolvedValue([{ deviceId: 'device-a' }]);
      const reply = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
      handler.onFileMessage = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
      const event = (id: string) => ({ sender: { sender_id: { open_id: 'owner' } }, message: {
        message_type: 'file', message_id: id, content: JSON.stringify({ file_key: 'key', file_name: 'report.txt' }),
      } });
      const first = (handler as any).handleMessageEvent(event('first_file'));
      await vi.waitFor(() => expect(handler.onFileMessage).toHaveBeenCalledOnce());
      const second = (handler as any).handleMessageEvent(event('second_file'));
      try {
        await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(2));
        revision++;
      } finally { release(); }
      await Promise.all([first, second]);
      expect(handler.onFileMessage).toHaveBeenCalledOnce();
      expect(reply).toHaveBeenCalledWith('second_file', expect.stringContaining('superseded'));
    });

    it('stages files without model execution and resolves replies after admission completes', async () => {
      const forwarded = vi.spyOn(handler as any, 'handleRegularCommand').mockResolvedValue(undefined);
      let complete!: () => void; let ready = false;
      handler.onFileMessage = vi.fn(() => new Promise(resolve => { complete = () => { ready = true; resolve(); }; }));
      handler.onResolveFile = () => ready ? { id: 'a'.repeat(64), deviceId: 'original', threadId: 'thread-1' } : undefined;
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'original' });
      mockBindingManager.getUserDevices.mockResolvedValue([{ deviceId: 'original' }]);
      const event = (type: string, id: string, content: object, parent_id?: string) => ({ sender: { sender_id: { open_id: 'owner' } }, message: { message_type: type, message_id: id, content: JSON.stringify(content), parent_id } });
      const file = (handler as any).handleMessageEvent(event('file', 'file_message', { file_key: 'file_key', file_name: 'report.pdf' }));
      await vi.waitFor(() => expect(handler.onFileMessage).toHaveBeenCalled());
      const reply = (handler as any).handleMessageEvent(event('text', 'reply', { text: 'Summarize this' }, 'file_message'));
      expect(forwarded).not.toHaveBeenCalled(); complete(); await Promise.all([file, reply]);
      expect(forwarded).toHaveBeenCalledOnce();
      expect(forwarded.mock.calls[0][3]).toBe('thread-1');
      expect(forwarded.mock.calls[0][7]).toMatchObject({ deviceId: 'original', id: 'a'.repeat(64) });
    });
    it('does not let failed admission feedback poison subsequent files or abort commands', async () => {
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'device' });
      mockBindingManager.getUserDevices.mockResolvedValue([{ deviceId: 'device' }]);
      const reply = vi.spyOn(handler as any, 'replyToMessage').mockRejectedValue(new Error('Feishu unavailable'));
      handler.onFileMessage = vi.fn().mockRejectedValueOnce(new Error('quota')).mockResolvedValue(undefined);
      const event = (id: string) => ({ sender: { sender_id: { open_id: 'owner' } }, message: { message_type: 'file', message_id: id, content: JSON.stringify({ file_key: 'key', file_name: 'data.txt' }) } });
      await Promise.all([(handler as any).handleMessageEvent(event('file_1')), (handler as any).handleMessageEvent(event('file_2'))]);
      expect(handler.onFileMessage).toHaveBeenCalledTimes(2); expect(reply).toHaveBeenCalled();
    });
    it('pins a file uploaded as a reply to the original owned device, not the active device', async () => {
      handler.onResolveFile = () => ({ id: 'a'.repeat(64), deviceId: 'original', threadId: 'thread-1' });
      handler.onFileMessage = vi.fn();
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'other' });
      mockBindingManager.getUserDevices.mockResolvedValue([{ deviceId: 'original' }, { deviceId: 'other' }]);
      await (handler as any).handleMessageEvent({ sender: { sender_id: { open_id: 'owner' } }, message: {
        message_type: 'file', message_id: 'file_new', parent_id: 'old_file', content: JSON.stringify({ file_key: 'key', file_name: 'next.txt' }),
      } });
      expect(handler.onFileMessage).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'original', threadId: 'thread-1' }));
    });
    it('uses serialized redemption for enrollment and key approval', async () => {
      const redemption = { bindingCode: { deviceId: 'device', devicePublicKey: 'test-key' }, alreadyBound: false, isFirstDevice: true };
      mockBindingManager.redeemBindingCode.mockResolvedValue(redemption);
      handler.onApproveDeviceKey = vi.fn();
      const reply = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
      await (handler as any).handleBindCommand('owner', 'source', '123456');
      expect(mockBindingManager.redeemBindingCode).toHaveBeenCalledWith('owner', '123456', 'Device', handler.onApproveDeviceKey, undefined);
      expect(reply).toHaveBeenCalledWith('source', expect.stringContaining('Device key approved'));
      mockBindingManager.redeemBindingCode.mockRejectedValue(new Error('other owner'));
      await (handler as any).handleBindCommand('stranger', 'source', '123456');
      expect(reply).toHaveBeenCalledWith('source', expect.stringContaining('Binding failed'));
    });
    it.each([
      { first: true, guidance: 'first device and will be set as active' },
      { first: false, guidance: '/thread to select a thread on this device' },
    ])('guides a new secure device through CLI startup with first=$first', async ({ first, guidance }) => {
      mockBindingManager.redeemBindingCode.mockResolvedValue({
        bindingCode: { deviceId: 'device', devicePublicKey: 'test-key' },
        alreadyBound: false, isFirstDevice: first, newDeviceEnrollment: true,
      });
      const reply = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
      await (handler as any).handleBindCommand('owner', 'source', '123456');
      expect(reply).toHaveBeenCalledWith('source', expect.stringContaining('Device key approved. Start the upgraded CLI.'));
      expect(reply).toHaveBeenCalledWith('source', expect.stringContaining(guidance));
      expect(reply).not.toHaveBeenCalledWith('source', expect.stringContaining('receive files'));
    });
    it('retains reconnect guidance for an existing secure device without promising file readiness', async () => {
      mockBindingManager.redeemBindingCode.mockResolvedValue({
        bindingCode: { deviceId: 'device', devicePublicKey: 'test-key' },
        alreadyBound: true, isFirstDevice: false, newDeviceEnrollment: false,
      });
      const reply = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
      await (handler as any).handleBindCommand('owner', 'source', '123456');
      expect(reply).toHaveBeenCalledWith('source',
        '🔐 Device key approved. Reconnect the upgraded CLI. Older credentialless CLIs cannot connect as this device.');
    });
    it('should send text message successfully', async () => {
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'msg_123' } });

      const result = await handler.sendMessage('ou_user_123', 'Hello World');

      expect(result).toBe(true);
      expect(mockClient.im.message.create).toHaveBeenCalledWith({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: 'ou_user_123',
          msg_type: 'text',
          content: JSON.stringify({ text: 'Hello World' })
        }
      });
    });

    it('should return false when sending fails', async () => {
      mockClient.im.message.create.mockRejectedValue(new Error('API Error'));

      const result = await handler.sendMessage('ou_user_123', 'Hello World');

      expect(result).toBe(false);
    });
  });

  describe('sendStreamingStart', () => {
    it('only abbreviates a home directory at a complete leading path boundary', async () => {
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'initial' } });
      const home = process.env.HOME;
      if (!home) return;
      const cases = [
        [home, '~'], [`${home}/project`, '~/project'],
        [`${home}-other/project`, `${home}-other/project`],
        [`/archive${home}/project`, `/archive${home}/project`],
      ];
      for (const [cwd, display] of cases) {
        await handler.sendStreamingStart('owner', 'Processing...', 'thread-9', cwd);
        const elements = JSON.parse(mockClient.im.message.create.mock.calls.at(-1)[0].data.content).body.elements;
        expect(elements[0].content).toBe(`🧵 **thread-9**  ·  📂 \`${display}\``);
      }
    });

    it('shows a header at creation, including an honest placeholder before the CLI resolves the thread', async () => {
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'initial' } });
      await handler.sendStreamingStart('owner');
      expect(JSON.parse(mockClient.im.message.create.mock.calls[0][0].data.content).body.elements.slice(0, 2)).toEqual([
        { tag: 'markdown', content: '🧵 **Resolving thread...**' }, { tag: 'hr' },
      ]);
      await handler.sendStreamingStart('owner', 'Processing...', 'thread-9', '/workspace/project');
      expect(JSON.parse(mockClient.im.message.create.mock.calls[1][0].data.content).body.elements.slice(0, 2)).toEqual([
        { tag: 'markdown', content: '🧵 **thread-9**  ·  📂 `/workspace/project`' }, { tag: 'hr' },
      ]);
    });

    it('should create interactive card', async () => {
      mockClient.im.message.create.mockResolvedValue({
        data: { message_id: 'msg_card_123' }
      });

      const result = await handler.sendStreamingStart('ou_user_123', '🤔 Thinking...');

      expect(result).toBe('msg_card_123');
      expect(mockClient.im.message.create).toHaveBeenCalledWith({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: 'ou_user_123',
          msg_type: 'interactive',
          content: expect.stringContaining('Thinking...')
        }
      });
    });

    it('should return null when creation fails', async () => {
      mockClient.im.message.create.mockRejectedValue(new Error('API Error'));

      const result = await handler.sendStreamingStart('ou_user_123');

      expect(result).toBeNull();
    });
  });

  describe('updateStreamingMessage', () => {
    it('acknowledges the exact continuation control and preserves it across streaming, finalization, and thread switching', async () => {
      const delivered = new Map<string, string>();
      mockClient.im.message.patch.mockImplementation(async request => {
        delivered.set(request.path.message_id, request.data.content); return {};
      });
      let sequence = 0;
      mockClient.im.message.create.mockImplementation(async request => {
        const id = `continued-${++sequence}`; delivered.set(id, request.data.content); return { data: { message_id: id } };
      });
      const send = vi.fn(async () => true);
      const cards = new WorkerContextCards({ ownsDevice: async () => true, available: () => true, send,
        refresh: (card, root) => handler.refreshWorkerContextCard(card, root) });
      handler.workerContexts = cards;
      const id = cards.register({ openId: 'owner', deviceId: 'device', threadId: 'thread-1', laneId: 'lane', generation: 0 })!;
      const elements = [...Array.from({ length: 210 }, (_, i) => ({ tag: 'markdown', content: `Row ${i}` })),
        ...createDelegationProgressElements({ taskId: 'task', backend: 'claude', phase: 'failed', startedAt: 1,
          ordinal: 1, activeToolCount: 0, events: [], hiddenEventCount: 0, contextActionId: id })];
      expect(await handler.updateStreamingMessage('root', elements, 'owner', 'thread-1')).toBe(true);
      const cardId = [...delivered].find(([, content]) => content.includes(id))![0];
      expect(cardId).not.toBe('root');
      expect(cards.rootFor(cardId)).toBe('root');
      const click = { operator: { open_id: 'owner' }, context: { open_message_id: cardId },
        action: { value: { action: 'worker_context_clear', id } } };
      expect((await handler.handleCardAction(click))?.toast.type).toBe('info');
      await Promise.all([
        handler.updateStreamingMessage('root', [...elements, { tag: 'markdown', content: 'Later output' }], 'owner', 'thread-1'),
        cards.resolve('device', { messageId: send.mock.calls[0][1].messageId, success: true }),
      ]);
      expect(delivered.get(cardId)).toContain('Context cleared');
      await handler.finalizeStreamingMessage('root', elements, undefined, 'owner', '/workspace/project', 'thread-1', [
        { id: 'thread-1', name: 'thread-1', status: 'idle' }, { id: 'thread-2', name: 'thread-2', status: 'idle' },
      ], 'thread-1');
      await (handler as any).refreshThreadSwitchButtons(cardId, 'thread-2');
      expect(delivered.get(cardId)).toContain('Context cleared');
      expect(delivered.get(cardId)).toContain('thread-2');
      expect((await handler.handleCardAction({ ...click, operator: { open_id: 'another-user' } }))?.toast.type).toBe('error');
      expect((await handler.handleCardAction({ ...click, context: {} }))?.toast.type).toBe('error');
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('does not authorize buttons from a rejected card patch', async () => {
      const send = vi.fn(async () => true);
      const cards = new WorkerContextCards({ ownsDevice: async () => true, available: () => true, send,
        refresh: (card, root) => handler.refreshWorkerContextCard(card, root) });
      handler.workerContexts = cards;
      const id = cards.register({ openId: 'owner', deviceId: 'device', threadId: 'thread', laneId: 'lane', generation: 0 })!;
      mockClient.im.message.patch.mockResolvedValue({ code: 123, msg: 'Rejected' });
      expect(await handler.updateStreamingMessage('root', [workerContextControl(id)], 'owner')).toBe(false);
      await expect(cards.click('owner', id, 'root')).rejects.toThrow('expired');
      expect(send).not.toHaveBeenCalled();
    });
    it('keeps one header on every streaming patch and does not duplicate it at completion', async () => {
      mockClient.im.message.patch.mockResolvedValue({});
      const output = [{ tag: 'markdown', content: 'Partial answer' }];
      await handler.updateStreamingMessage('card', output, 'owner', 'thread-9', '/workspace/project');
      await handler.updateStreamingMessage('card', [...output, { tag: 'markdown', content: 'Tool finished' }], 'owner', 'thread-9', '/workspace/project');
      await handler.finalizeStreamingMessage('card', output, undefined, 'owner', '/workspace/project', 'thread-9');
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(3);
      for (const [{ data }] of mockClient.im.message.patch.mock.calls) {
        const elements = JSON.parse(data.content).body.elements;
        expect(elements[0]).toEqual({ tag: 'markdown', content: '🧵 **thread-9**  ·  📂 `/workspace/project`' });
        expect(elements.filter(element => element.content?.includes('🧵'))).toHaveLength(1);
      }
      expect(output).toEqual([{ tag: 'markdown', content: 'Partial answer' }]);
    });

    const tableError = { response: { data: { code: 230099,
      msg: 'Failed to create card content, ext=ErrCode: 11310; ErrMsg: card table number over limit; ErrorValue: table;' } } };
    const markdownError = { response: { data: { code: 230099,
      msg: 'Failed to create card content, ext=ErrCode: 11311; ErrPath: ROOT -> body -> elements -> [7](tag: markdown); ErrMsg: markdown content parse error; ErrorValue: markdown;' } } };
    const contentErrors = [['table limit', tableError], ['Markdown parse', markdownError]] as const;

    it('delivers a table-heavy reply across cards instead of stalling after a successful prefix', async () => {
      const rows = Array.from({ length: 20 }, (_, index) => ({ tag: 'markdown',
        content: `| Name | Value |\n| --- | --- |\n| table-${index} | 1 |` }));
      const delivered = new Map<string, any[]>();
      const validate = (content: string) => {
        const elements = JSON.parse(content).body.elements;
        const tables = elements.filter(element => element.content?.includes('| --- | --- |'));
        if (tables.length > 3) throw tableError;
        return elements;
      };
      mockClient.im.message.patch.mockImplementation(async ({ path, data }) => {
        delivered.set(path.message_id, validate(data.content));
        return {};
      });
      mockClient.im.message.create.mockImplementation(async ({ data }) => {
        const elements = validate(data.content);
        const message_id = `continuation-${delivered.size}`;
        delivered.set(message_id, elements);
        return { data: { message_id } };
      });
      expect(await handler.updateStreamingMessage('root', rows.slice(0, 15), 'user')).toBe(true);
      expect(delivered.size).toBe(5);
      expect(await handler.updateStreamingMessage('root', rows, 'user')).toBe(true);
      expect(delivered.size).toBe(7);
      const received = Array.from(delivered.values()).flat().filter(element => element.content?.includes('| --- | --- |'));
      expect(received).toEqual(rows);
      const calls = mockClient.im.message.create.mock.calls.length + mockClient.im.message.patch.mock.calls.length;
      expect(await handler.updateStreamingMessage('root', rows, 'user')).toBe(true);
      expect(mockClient.im.message.create.mock.calls.length + mockClient.im.message.patch.mock.calls.length).toBe(calls);
    });

    it.each(contentErrors)('retries a %s rejection once as text and keeps that card in text mode', async (_reason, error) => {
      mockClient.im.message.patch.mockRejectedValueOnce(error).mockResolvedValue({});
      const elements = [{ tag: 'markdown', content: 'A renderer-specific table fragment' }];
      expect(await handler.updateStreamingMessage('root', elements, 'user')).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(2);
      const fallback = JSON.parse(mockClient.im.message.patch.mock.calls[1][0].data.content);
      expect(fallback.body.elements[0].content).toContain('Resolving thread...');
      expect(fallback.body.elements.some(element => element.content?.includes('```text\nA renderer-specific table fragment'))).toBe(true);
      expect(await handler.updateStreamingMessage('root', elements, 'user')).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(2);
      expect(await handler.updateStreamingMessage('root', [{ tag: 'markdown', content: 'Later output' }], 'user')).toBe(true);
      expect(JSON.parse(mockClient.im.message.patch.mock.calls[2][0].data.content).body.elements[0].content).toContain('```text');
    });

    it.each(contentErrors)('recovers continuation creation from a %s rejection without duplicating cards', async (_reason, error) => {
      mockClient.im.message.patch.mockResolvedValue({});
      // The SDK can return an API error body without rejecting its promise.
      mockClient.im.message.create.mockResolvedValueOnce(error.response.data)
        .mockResolvedValue({ data: { message_id: 'continuation' } });
      const elements = Array.from({ length: 190 }, (_, index) => ({ tag: 'markdown', content: `Line ${index}` }));
      expect(await handler.updateStreamingMessage('root', elements, 'user')).toBe(true);
      expect(mockClient.im.message.create).toHaveBeenCalledTimes(2);
      expect(await handler.updateStreamingMessage('root', elements, 'user')).toBe(true);
      expect(mockClient.im.message.create).toHaveBeenCalledTimes(2);
      expect(mockClient.im.message.patch).toHaveBeenCalledOnce();
      const root = JSON.parse(mockClient.im.message.patch.mock.calls[0][0].data.content);
      expect(root.body.elements[0].content).toBe('🧵 **Resolving thread...**');
      expect(root.body.elements[2].content).toBe('Line 0');
      const continuation = JSON.parse(mockClient.im.message.create.mock.calls[1][0].data.content);
      expect(continuation.body.elements.some(element => element.content?.startsWith('```text\n'))).toBe(true);
    });

    it.each(contentErrors)('stops after a failed %s fallback instead of looping on the same rejection', async (_reason, error) => {
      mockClient.im.message.patch.mockRejectedValue(error);
      const elements = [{ tag: 'markdown', content: 'Rejected content' }];
      expect(await handler.updateStreamingMessage('root', elements, 'user')).toBe(false);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(2);
      expect(await handler.updateStreamingMessage('root', elements, 'user')).toBe(false);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(3);
      mockClient.im.message.patch.mockResolvedValue({});
      expect(await handler.updateStreamingMessage('root', elements, 'user')).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(4);
      const recovered = JSON.parse(mockClient.im.message.patch.mock.calls[3][0].data.content);
      expect(recovered.body.elements.some(element => element.content === '```text\nRejected content\n```')).toBe(true);
      expect(await handler.updateStreamingMessage('root', elements, 'user')).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(4);
    });

    it.each(contentErrors)('preserves a finalized %s fallback when thread switch buttons are refreshed', async (_reason, error) => {
      mockClient.im.message.patch.mockRejectedValueOnce(error).mockResolvedValue({});
      const threads = [{ id: 't1', name: 'default', status: 'idle' as const },
        { id: 't2', name: 'thread-2', status: 'idle' as const }];
      expect(await handler.finalizeStreamingMessage('root', [{ tag: 'markdown', content: 'Renderer fragment' }],
        undefined, 'user', '/workspace', 'default', threads, 't1')).toBe(true);
      await (handler as any).refreshThreadSwitchButtons('root', 't2');
      const elements = JSON.parse(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content).body.elements;
      expect(elements.some(element => element.content === '```text\nRenderer fragment\n```')).toBe(true);
      expect(elements.some(element => element.content === 'Renderer fragment')).toBe(false);
      expect(JSON.stringify(elements)).toContain('switch_thread');
    });

    it('keeps a healthy six-figure byte payload intact and bisects it only on rejection', async () => {
      const content = 'x'.repeat(150_000);
      const elements = [createMarkdownElement(content)];
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      expect(await handler.updateStreamingMessage('healthy', elements, 'user')).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledOnce();
      expect(mockClient.im.message.patch.mock.lastCall[0].data.content).toContain(content);
      expect(mockClient.im.message.create).not.toHaveBeenCalled();
      mockClient.im.message.patch.mockResolvedValueOnce({ code: 230099, msg: 'ErrCode: 200800' });
      mockClient.im.message.create.mockResolvedValue({ code: 0, data: { message_id: 'right' } });
      expect(await handler.updateStreamingMessage('rejected', elements, 'user')).toBe(true);
      for (const method of [mockClient.im.message.patch, mockClient.im.message.create]) {
        const payload = method.mock.lastCall[0].data.content;
        expect(payload).toContain('x'.repeat(75_000));
        expect(Buffer.byteLength(payload)).toBeLessThan(76_000);
      }
      expect(await handler.updateStreamingMessage('rejected', elements, 'user')).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(3);
      expect(mockClient.im.message.create).toHaveBeenCalledOnce();
    });

    it('splits only a rejected continuation and keeps the accepted reflow on later updates', async () => {
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      mockClient.im.message.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'continuation' } })
        .mockResolvedValueOnce({ code: 0, data: { message_id: 'extra' } });
      const elements = Array.from({ length: 190 }, (_, index) => ({ tag: 'markdown', content: `Line ${index}` }));
      expect(await handler.updateStreamingMessage('root', elements, 'user')).toBe(true);
      mockClient.im.message.patch.mockClear();
      elements[elements.length - 1] = { tag: 'markdown', content: 'Later private output' };
      mockClient.im.message.patch.mockRejectedValueOnce({ response: { data: {
        code: 230099, msg: 'Failed to create card content, ext=ErrCode: 200800; ErrMsg: create universal card fail;', log_id: 'trace-1',
      } } });

      expect(await handler.updateStreamingMessage('root', elements, 'user')).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(2);
      expect(console.info).toHaveBeenCalledWith('[DeliveryDiagnostics]', expect.objectContaining({
        operation: 'update', index: 1, status: 'failure', apiCode: 230099, subCode: 200800, traceId: 'trace-1',
      }));
      expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain('Later private output');
      expect(await handler.updateStreamingMessage('root', elements, 'user')).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(2);
      expect(mockClient.im.message.create).toHaveBeenCalledTimes(2);
      const before = JSON.parse(mockClient.im.message.patch.mock.calls[0][0].data.content).body.elements;
      const after = [mockClient.im.message.patch, mockClient.im.message.create]
        .flatMap(method => JSON.parse(method.mock.lastCall[0].data.content).body.elements);
      const lines = (items: any[]) => items.filter(item => /^(Line |Later )/.test(item.content));
      expect(lines(after)).toEqual(lines(before));
      expect(mockClient.im.message.patch.mock.calls.every(([request]) => request.path.message_id === 'continuation')).toBe(true);
      expect(await handler.updateStreamingMessage('root', elements, 'user')).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(2);
    });


    const rejection = { code: 230099, msg: 'ext=ErrCode: 200800; ErrMsg: rejected' };

    it('splits an explicitly rejected create without resending accepted history', async () => {
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      mockClient.im.message.create.mockResolvedValueOnce(rejection)
        .mockResolvedValueOnce({ code: 0, data: { message_id: 'left' } })
        .mockResolvedValueOnce({ code: 0, data: { message_id: 'right' } });
      const elements = Array.from({ length: 200 }, (_, index) => createMarkdownElement('Item ' + index));
      const onDelivered = vi.fn();
      expect(await handler.finalizeStreamingMessage('root', elements, undefined, 'user', undefined,
        'default', undefined, undefined, undefined, undefined, true, { onDelivered })).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledOnce();
      expect(mockClient.im.message.create).toHaveBeenCalledTimes(3);
      expect(onDelivered).toHaveBeenCalledWith(['root', 'left', 'right']);
      const actual = [mockClient.im.message.patch.mock.calls[0], ...mockClient.im.message.create.mock.calls.slice(1)]
        .flatMap(([request]) => JSON.parse(request.data.content).body.elements)
        .filter(item => item.content?.startsWith('Item '));
      expect(actual).toEqual(elements);
    });

    it('clears moved tool owners before reusing a shifted continuation', async () => {
      const cards = new Map<string, string>();
      const write = (id: string, content: string) => {
        cards.set(id, content);
        return { code: 0, data: { message_id: id } };
      };
      mockClient.im.message.patch.mockImplementation(async ({ path, data }) => write(path.message_id, data.content));
      mockClient.im.message.create.mockImplementation(async ({ data }) => write('page-' + cards.size, data.content));
      const elements = Array.from({ length: 66 }, (_, index) => createToolCallElement({
        name: 'Read', id: 'read-' + index, elementIndex: index, inputElements: [createMarkdownElement('Input ' + index)],
      }));
      expect(await handler.updateStreamingMessage('root', elements, 'user')).toBe(true);
      expect(cards.size).toBeGreaterThan(1);
      const before = cards.size;
      mockClient.im.message.patch.mockRejectedValueOnce({ response: { status: 400, data: rejection } });
      elements[0] = createToolCallElement({ name: 'Edit', elementIndex: 0, inputElements: [createMarkdownElement('Edit')] });
      expect(await handler.updateStreamingMessage('root', elements, 'user')).toBe(true);
      expect(cards.size).toBe(before + 1);
      const ids = [...cards.values()].flatMap(content => JSON.parse(content).body.elements)
        .map(item => item.element_id).filter(id => id?.startsWith('tc_'));
      expect(ids).toEqual(elements.map(item => item.element_id));
      const calls = mockClient.im.message.patch.mock.calls.length;
      expect(await handler.updateStreamingMessage('root', elements, 'user')).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(calls);
    });

    it('isolates the answer with its exact queue, file parent and refreshable thread controls', async () => {
      const bind = vi.fn();
      handler.inlineFiles = { bind, remember: vi.fn(), rootFor: () => 'root',
        write: (_id: string, _root: string, content: string, send: (content: string) => Promise<any>) => send(content) } as any;
      mockClient.im.message.patch.mockResolvedValue(rejection);
      mockClient.im.message.create.mockResolvedValue({ code: 0, data: { message_id: 'answer' } });
      const onDelivered = vi.fn();
      const threads = [{ id: 'thread', name: 'default', status: 'idle' as const }];
      const queue = { id: 'queue', threadId: 'thread', threadName: 'default', backend: 'codex',
        preview: 'Continue', cwd: os.tmpdir(), pendingCount: 1, expiresAt: Date.now() + 60000 };
      const elements = [createToolCallElement({ name: 'Read', elementIndex: 1 }), createMarkdownElement('The final answer')];
      expect(await handler.finalizeStreamingMessage('root', elements, undefined, 'user', undefined,
        'default', threads, 'thread', queue, undefined, true, { onDelivered })).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(3);
      expect(mockClient.im.message.create).toHaveBeenCalledOnce();
      const content = mockClient.im.message.create.mock.lastCall[0].data.content;
      expect(content).toContain('earlier details');
      expect(content).toContain('The final answer');
      expect(content).not.toContain('tc_1');
      expect(content).toContain('queue_confirm');
      expect(content).toContain('switch_thread');
      expect(onDelivered).toHaveBeenCalledWith(['root', 'answer'], 'answer');
      expect(bind).toHaveBeenCalledWith('root', 'answer');
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      expect(await handler.refreshThreadSwitchButtons('answer', 'thread')).toBe(true);
      const updated = mockClient.im.message.patch.mock.lastCall[0].data.content;
      expect(updated.match(/switch_thread/g)).toEqual(content.match(/switch_thread/g));
      expect(updated).toContain('The final answer');
    });

    it('stops after a lost route and never reflows a bare menu', async () => {
      let owned = true;
      const onDelivered = vi.fn();
      mockClient.im.message.patch.mockImplementation(async () => { owned = false; return rejection; });
      const elements = [createMarkdownElement('One'), createMarkdownElement('Two')];
      expect(await handler.finalizeStreamingMessage('root', elements, undefined, 'user', undefined,
        undefined, undefined, undefined, undefined, undefined, true, { current: async () => owned, onDelivered })).toBe(false);
      expect(mockClient.im.message.patch).toHaveBeenCalledOnce();
      expect(await handler.finalizeStreamingMessage('menu', elements, undefined, 'user', undefined,
        undefined, undefined, undefined, undefined, undefined, true, { bare: true, onDelivered })).toBe(false);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(2);
      expect(mockClient.im.message.create).not.toHaveBeenCalled();
      expect(onDelivered).not.toHaveBeenCalled();
    });

    it.each(['patch', 'create'])('requires an explicit success receipt for a recovery %s', async method => {
      mockClient.im.message.patch.mockResolvedValueOnce(rejection).mockResolvedValue(method === 'patch' ? {} : { code: 0 });
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'unconfirmed' } });
      const elements = [createMarkdownElement('One'), createMarkdownElement('Two')];
      const onDelivered = vi.fn();
      expect(await handler.finalizeStreamingMessage('root', elements, undefined, 'user', undefined,
        undefined, undefined, undefined, undefined, undefined, true, { onDelivered })).toBe(false);
      expect(mockClient.im.message.create).toHaveBeenCalledTimes(method === 'patch' ? 0 : 1);
      expect(onDelivered).not.toHaveBeenCalled();
    });

    it('does not retry an ambiguous continuation create or report its delivery', async () => {
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      mockClient.im.message.create.mockRejectedValue({ response: { status: 503, data: rejection } });
      const elements = Array.from({ length: 190 }, (_, index) => createMarkdownElement('Body ' + index));
      const onDelivered = vi.fn();
      expect(await handler.finalizeStreamingMessage('root', elements, undefined, 'user', undefined,
        undefined, undefined, undefined, undefined, undefined, true, { onDelivered })).toBe(false);
      expect(mockClient.im.message.create).toHaveBeenCalledOnce();
      expect(onDelivered).not.toHaveBeenCalled();
    });

    it('keeps an independent reply formatted after a Markdown fallback', async () => {
      mockClient.im.message.patch.mockRejectedValueOnce(markdownError).mockResolvedValue({});
      expect(await handler.updateStreamingMessage('rejected', [{ tag: 'markdown', content: 'Rejected fragment' }], 'user-a')).toBe(true);
      const normal = [{ tag: 'markdown', content: '**Another reply**' }];
      expect(await handler.updateStreamingMessage('healthy', normal, 'user-b')).toBe(true);
      const request = mockClient.im.message.patch.mock.calls.at(-1)[0];
      expect(request.path.message_id).toBe('healthy');
      expect(JSON.parse(request.data.content).body.elements).toEqual([
        { tag: 'markdown', content: '🧵 **Resolving thread...**' }, { tag: 'hr' }, ...normal,
      ]);
    });

    it('should update message within limit', async () => {
      mockClient.im.message.patch.mockResolvedValue({});

      const elements = [{ tag: 'markdown', content: 'Short content' }];
      const result = await handler.updateStreamingMessage('msg_123', elements, 'ou_user_123');

      expect(result).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledWith({
        path: { message_id: 'msg_123' },
        data: {
          content: JSON.stringify({
            schema: '2.0',
            header: { template: 'blue', title: { tag: 'plain_text', content: 'Thread · Running' } },
            body: {
              elements: [
                { tag: 'markdown', content: '🧵 **Resolving thread...**' },
                { tag: 'hr' },
                {
                  tag: 'markdown',
                  content: 'Short content'
                }
              ]
            }
          })
        }
      });
    });

    it('should create continuation messages when content exceeds limit', async () => {
      mockClient.im.message.patch.mockResolvedValue({});
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'msg_456' } });

      // 190 elements > CARD_ELEMENT_LIMIT (180), triggers chunking
      const longElements = [];
      for (let i = 0; i < 190; i++) {
        longElements.push({ tag: 'markdown', content: 'line ' + i });
      }

      const result = await handler.updateStreamingMessage('msg_123', longElements, 'ou_user_123');

      expect(result).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalled();
      expect(mockClient.im.message.create).toHaveBeenCalled();
    });

    it('should handle multiple chunks', async () => {
      mockClient.im.message.patch.mockResolvedValue({});
      mockClient.im.message.create
        .mockResolvedValueOnce({ data: { message_id: 'msg_456' } })
        .mockResolvedValueOnce({ data: { message_id: 'msg_789' } });

      // 370 elements force at least 3 chunks after header and indicator reserves.
      const veryLongElements = [];
      for (let i = 0; i < 370; i++) {
        veryLongElements.push({ tag: 'markdown', content: 'line ' + i });
      }

      const result = await handler.updateStreamingMessage('msg_123', veryLongElements, 'ou_user_123');

      expect(result).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(1);
      expect(mockClient.im.message.create).toHaveBeenCalledTimes(2);
    });

    it('should not create continuation message if openId not provided', async () => {
      mockClient.im.message.patch.mockResolvedValue({});

      const longContent = Array.from({ length: 190 }, (_, index) => ({ tag: 'markdown', content: `Line ${index}` }));
      const result = await handler.updateStreamingMessage('msg_123', longContent);

      expect(result).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalled();
      expect(mockClient.im.message.create).not.toHaveBeenCalled();
    });

    it('should return false when patch fails', async () => {
      mockClient.im.message.patch.mockRejectedValue(new Error('API Error'));

      const result = await handler.updateStreamingMessage('msg_123', [{ tag: 'markdown', content: 'Content' }]);

      expect(result).toBe(false);
    });
  });

  describe('inline files share the serialized assistant composer', () => {
    const visibleFiles = (content: string, count: number) => {
      const elements = JSON.parse(content).body.elements;
      const index = elements.findIndex((e: any) => e.element_id === 'output_files_inline');
      expect(index).toBeGreaterThan(0);
      expect(elements[index].expanded).toBe(true);
      expect(elements[index].header.title.content).toBe(`Files (${count})`);
      const footer = elements.findIndex((e: any) => e.tag === 'markdown' && e.content?.startsWith('✅ Completed'));
      const controls = elements.findIndex((e: any) => e.tag === 'column_set'
        && e.columns?.some((c: any) => c.elements?.some((b: any) => b.behaviors?.[0]?.value.action === 'switch_thread')));
      expect(footer).toBeGreaterThan(index); expect(controls).toBeGreaterThan(footer);
      expect(JSON.stringify(elements.slice(controls))).toContain('switch_thread');
      return elements[index];
    };
    it('keeps earlier tool cards intact when files arrive during a long stream and binds the completed tail', async () => {
      const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'late-files-')));
      const home = vi.spyOn(os, 'homedir').mockReturnValue(root);
      const owner = { rootId: 'first', messageId: 'request', openId: 'owner', deviceId: 'device', epoch: 'epoch', threadId: 'thread' };
      const pages = new Map<string, string>();
      let offered = false;
      const inline = new InlineFileCards(path.join(root, 'journal'), {
        owns: async () => true,
        rows: identity => !offered || identity.messageId !== owner.messageId ? [] : Array.from({ length: 6 }, (_, i) => ({ ...owner, id: String(i).padStart(64, '0'),
          name: `report-${i}.csv`, generation: 1, status: 'Ready', op: 'get' as const, expiresAt: Date.now() + 60000 })),
        patch: async (id, content) => { pages.set(id, content); },
      });
      handler.inlineFiles = inline;
      mockClient.im.message.patch.mockImplementation(async ({ path: target, data }) => {
        pages.set(target.message_id, data.content); return { code: 0 };
      });
      mockClient.im.message.create.mockImplementation(async ({ data }) => {
        const id = `page-${pages.size}`;
        pages.set(id, data.content); return { code: 0, data: { message_id: id } };
      });
      try {
        // Seven pages of five-node tool calls. The last page fits ordinary output but needs room for Files.
        const tools = Array.from({ length: 35 * 6 + 28 }, (_, i) => createToolCallElement({
          elementIndex: i, id: `call-${i}`, name: 'Read', inputElements: [createMarkdownElement('Input')],
          resultElements: [createMarkdownElement('Result')],
        }));
        const update = () => handler.updateStreamingMessage(owner.rootId, tools, owner.openId, 'default', undefined,
          { source: 'tool', text: 'Reading' });
        await inline.admit(owner);
        expect(inline.hasRoot(owner.rootId)).toBe(true);
        expect(await update()).toBe(true);
        expect(pages.size).toBe(7);
        const sealed = [...pages.entries()].slice(0, -1);
        mockClient.im.message.create.mockClear();
        mockClient.im.message.patch.mockClear();
        for (let i = 0; i < 100; i++) await inline.admit({ ...owner, messageId: `pending-${i}`, rootId: `root-${i}` });
        expect(inline.hasRoot(owner.rootId)).toBe(false);
        expect(await update()).toBe(true);
        offered = true;
        await inline.admit(owner);
        expect(inline.hasRoot(owner.rootId)).toBe(true);
        expect(await update()).toBe(true);
        expect(mockClient.im.message.patch).not.toHaveBeenCalled();
        expect(mockClient.im.message.create).not.toHaveBeenCalled();

        const threads = [{ id: owner.threadId, name: 'default', status: 'idle' as const }];
        expect(await handler.finalizeStreamingMessage(owner.rootId, tools, undefined, owner.openId,
          undefined, 'default', threads, owner.threadId)).toBe(true);
        expect(mockClient.im.message.create).toHaveBeenCalledTimes(1);
        expect(mockClient.im.message.patch.mock.calls.every(([p]: any) => p.path.message_id === 'page-6')).toBe(true);
        expect([...pages.entries()].slice(0, -2)).toEqual(sealed);
        const all = [...pages.values()].flatMap(wire => JSON.parse(wire).body.elements);
        expect(all.filter(e => e.element_id?.startsWith('tc_')).map(e => e.element_id)).toEqual(tools.map(e => e.element_id));
        expect(all.filter(e => e.element_id === 'output_files_inline')).toHaveLength(1);
        expect(all.some(e => e.element_id === 'execution_activity')).toBe(false);
        visibleFiles(pages.get('page-7')!, 6);
        expect(await inline.allows({ ...owner, generation: 1 }, 'page-7')).toBe(true);
        expect(await inline.allows({ ...owner, generation: 1 }, 'page-6')).toBe(false);
      } finally { await inline.destroy(); home.mockRestore(); await fs.rm(root, { recursive: true, force: true }); }
    });

    it('keeps completed pages stable when the first activity arrives late and when the activity disappears', () => {
      const header = [createMarkdownElement('Thread'), { tag: 'hr' }];
      const body = Array.from({ length: 530 }, (_, i) => createMarkdownElement(`Row ${i}`));
      const split = (activity?: any) => (handler as any).splitElementsIntoChunks([...header, ...body], header, [], activity);
      const pages = split();
      expect(pages).toHaveLength(4);
      for (const text of ['Running', '&'.repeat(240)]) {
        const activity = { tag: 'markdown', element_id: 'execution_activity', content: text };
        const active = split(activity);
        expect(active.slice(0, -1)).toEqual(pages.slice(0, -1));
        expect(active.at(-1)).toEqual([...pages.at(-1), activity]);
      }
    });

    it.each([139, 140, 141, 168, 179, 180])('reserves only the last card of a %i-node reply for Files', total => {
      const header = [createMarkdownElement('Thread'), { tag: 'hr' }];
      const footer = [createMarkdownElement('Completed')];
      const body = Array.from({ length: total - 3 }, (_, i) => createMarkdownElement(`Answer ${i}`));
      const chunks = (handler as any).splitElementsIntoChunks([...header, ...body, ...footer], header,
        footer, undefined, true, true);
      expect(chunks).toHaveLength(total + 1 <= 140 ? 1 : 2);
      expect(chunks.at(-1).slice(-2)).toEqual([body.at(-1), ...footer]);
      expect(chunks.flat().filter((element: any) => element.content?.startsWith('Answer '))).toEqual(body);
      for (const chunk of chunks) expect(1 + (handler as any).countTaggedNodes(chunk, true)).toBeLessThanOrEqual(180);
      expect(1 + (handler as any).countTaggedNodes(chunks.at(-1), true)).toBeLessThanOrEqual(140);
    });

    it('keeps Markdown above the Files byte budget intact on an ordinary page', () => {
      const large = createMarkdownElement('\u{1f680}'.repeat(716000));
      const tail = createMarkdownElement('Conclusion');
      const footer = [createMarkdownElement('Completed')];
      const pages = (handler as any).splitElementsIntoChunks([large, tail, ...footer], [],
        footer, undefined, true, true);
      expect(pages).toHaveLength(2);
      expect(pages[0][0] === large).toBe(true);
      expect((handler as any).cardByteLength(pages[0])).toBeGreaterThan(2_850_000);
      expect((handler as any).cardByteLength(pages[0])).toBeLessThanOrEqual(2_900_000);
      expect((handler as any).cardByteLength(pages[1])).toBeLessThanOrEqual(2_850_000);
      expect(pages[1].slice(-2)).toEqual([tail, ...footer]);
    });

    it('uses the delivered layout when the file parent changes during queue and thread binding', async () => {
      const pages = new Map<string, string>();
      let active = true;
      const bind = vi.fn(async () => {});
      handler.inlineFiles = {
        hasRoot: () => active, rootFor: () => active ? 'root' : undefined, remember: () => {}, bind,
        write: (_id: string, _root: string, content: string, send: (content: string) => Promise<any>) => send(content),
      } as any;
      mockClient.im.message.patch.mockImplementation(async ({ path: target, data }) => {
        pages.set(target.message_id, data.content); return { code: 0 };
      });
      mockClient.im.message.create.mockImplementation(async ({ data }) => {
        const id = `page-${pages.size}`;
        pages.set(id, data.content);
        active = false;
        return { code: 0, data: { message_id: id } };
      });
      const threads = [{ id: 'thread', name: 'default', status: 'idle' as const }];
      const queue = { id: 'queue', threadId: 'thread', threadName: 'default', backend: 'codex',
        preview: 'Continue', cwd: os.tmpdir(), pendingCount: 1, expiresAt: Date.now() + 60000 };
      const onDelivered = vi.fn();
      const split = vi.spyOn(handler as any, 'splitElementsIntoChunks');
      const body = Array.from({ length: 155 }, (_, i) => createMarkdownElement(`Body ${i}`));
      expect(await handler.finalizeStreamingMessage('root', body, undefined, 'owner', undefined, 'default',
        threads, 'thread', queue, undefined, true, { onDelivered })).toBe(true);
      const queueCard = [...pages].find(([, wire]) => wire.includes('queue_confirm'))![0];
      const last = [...pages.keys()].at(-1)!;
      expect(split).toHaveBeenCalledTimes(1);
      expect(pages.size).toBe(2);
      expect(onDelivered).toHaveBeenCalledWith([...pages.keys()], queueCard);
      expect(bind).toHaveBeenCalledWith('root', last);
      expect(pages.get(last)).toContain('switch_thread');
      expect(await handler.refreshThreadSwitchButtons(last, 'thread')).toBe(true);
      expect(pages.get(last)).toContain('switch_thread');
    });

    it.each(['ready', 'disabled'] as const)('keeps %s late offers expanded ahead of real thread controls after recomposition and recovery', async status => {
      const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'visible-files-')));
      const home = vi.spyOn(os, 'homedir').mockReturnValue(root);
      mockClient.im.message.create.mockResolvedValue({ code: 0, data: { message_id: 'actual-parent' } });
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      const owner = { messageId: 'request', rootId: 'actual-parent', openId: 'owner', deviceId: 'device', epoch: 'epoch', threadId: 'thread' };
      let ready = false;
      const make = () => new InlineFileCards(path.join(root, 'journal'), { owns: async () => true,
        rows: () => ready && status === 'ready' ? Array.from({ length: 16 }, (_, i) => ({ ...owner, id: (i + 1).toString(16).padStart(64, '0'), name: `report-${i + 1}.csv`, generation: 1, status: 'Ready', op: 'get' as const })) : [],
        patch: (id, content) => handler.patchInlineOutputCard(id, content) });
      let inline = make(); handler.inlineFiles = inline;
      const latest = () => mockClient.im.message.patch.mock.calls.filter(([p]: any) => p.path.message_id === 'actual-parent').at(-1)![0].data.content;
      try {
        await handler.sendStreamingStart('owner'); await inline.admit(owner);
        const threads: any[] = [{ id: 'thread', name: 'default', status: 'idle' }, { id: 'other', name: 'review', status: 'idle' }];
        expect(await handler.finalizeStreamingMessage(owner.rootId, [{ tag: 'markdown', content: 'Final answer' }], undefined, 'owner', undefined, 'default', threads, 'thread')).toBe(true);
        expect(latest()).not.toContain('output_files_inline'); ready = true;
        if (status === 'disabled') await inline.hints('device', { messageId: 'request', threadId: 'thread', generation: 1, names: ['report.csv'] }, 'disabled');
        else await inline.refresh('device', 'request');
        let panel = visibleFiles(latest(), status === 'ready' ? 16 : 1);
        if (status === 'ready') {
          const next = panel.elements.find((e: any) => e.text?.content === 'Next'); await inline.page('owner', owner.rootId, next.behaviors[0].value);
        } else {
          expect(panel.elements.find((e: any) => e.tag === 'button')).toMatchObject({ disabled: true });
          expect(JSON.stringify(panel)).not.toContain('output_file"');
        }
        await (handler as any).refreshThreadSwitchButtons(owner.rootId, 'other');
        visibleFiles(latest(), status === 'ready' ? 16 : 1);
        expect(latest()).toContain('Final answer'); expect(latest()).toContain('✓ review');
        const completed = latest();
        expect(JSON.parse(completed).header.template).toBe('green');
        expect(await handler.updateStreamingMessage(owner.rootId, [{ tag: 'markdown', content: 'Late output' }], 'owner')).toBe(false);
        visibleFiles(latest(), status === 'ready' ? 16 : 1);
        expect(latest()).toEqual(completed);
        await inline.destroy();
        // Recover an older journal body generated by the real handler without the new anchors.
        const journal = path.join(root, 'journal', 'parents.json');
        const saved = JSON.parse(await fs.readFile(journal, 'utf8'));
        const legacy = JSON.parse(saved.parents[0].base);
        for (const element of legacy.body.elements) if (['assistant_footer', 'assistant_threads'].includes(element.element_id)) delete element.element_id;
        saved.parents[0].base = JSON.stringify(legacy); await fs.writeFile(journal, JSON.stringify(saved));
        const beforeRecovery = mockClient.im.message.patch.mock.calls.length;
        inline = make(); handler.inlineFiles = inline; await inline.refresh('device', 'request');
        expect(mockClient.im.message.patch.mock.calls.length).toBeGreaterThan(beforeRecovery);
        panel = visibleFiles(latest(), status === 'ready' ? 16 : 1);
        expect(latest()).toContain('Final answer'); expect(mockClient.im.message.create).toHaveBeenCalledTimes(1);
        expect(JSON.parse(latest()).header).toEqual(JSON.parse(completed).header);
      } finally { await inline.destroy(); home.mockRestore(); await fs.rm(root, { recursive: true, force: true }); }
    });
    it('binds the actual final continuation and preserves body, images, tools, footer and controls', async () => {
      const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'inline-handler-')));
      const home = vi.spyOn(os, 'homedir').mockReturnValue(root);
      let sequence = 0; mockClient.im.message.create.mockImplementation(async () => ({ code: 0, data: { message_id: `actual-${++sequence}` } }));
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      const inline = new InlineFileCards(path.join(root, 'journal'), {
        owns: async () => true, rows: () => [{ messageId: 'request', openId: 'owner', deviceId: 'device', threadId: 'thread', epoch: 'epoch', id: 'a'.repeat(64), name: 'report.csv', generation: 1, status: 'Ready', op: 'get' }],
        patch: (id, content) => handler.patchInlineOutputCard(id, content),
      }); handler.inlineFiles = inline;
      try {
        const actual = await handler.sendStreamingStart('owner'); expect(actual).toBe('actual-1');
        await inline.admit({ messageId: 'request', rootId: actual!, openId: 'owner', deviceId: 'device', epoch: 'epoch', threadId: 'thread' });
        const body = Array.from({ length: 230 }, (_, i) => ({ tag: 'markdown', content: `Body ${i}` }));
        body.push({ tag: 'img', img_key: 'synthetic-image' } as any);
        const threads: any[] = [{ id: 'thread', name: 'default', status: 'idle' }];
        expect(await handler.finalizeStreamingMessage(actual!, body, 'session', 'owner', undefined, 'thread', threads, 'thread')).toBe(true);
        const creates = mockClient.im.message.create.mock.calls;
        const finalId = `actual-${creates.length}`;
        const patches = mockClient.im.message.patch.mock.calls.map(([value]: any) => value);
        const final = patches.filter((p: any) => p.path.message_id === finalId).at(-1);
        expect(final).toBeDefined(); expect(final.data.content).toContain('output_files_inline');
        expect(final.data.content).toContain('Body 229'); expect(final.data.content).toContain('synthetic-image');
        expect(final.data.content).toContain('Completed'); expect(final.data.content).toContain('switch_thread');
        visibleFiles(final.data.content, 1);
        await (handler as any).refreshThreadSwitchButtons(finalId, 'other-thread');
        const refreshed = mockClient.im.message.patch.mock.calls.filter(([p]: any) => p.path.message_id === finalId).at(-1)![0];
        expect(refreshed.data.content).toContain('output_files_inline');
        expect(refreshed.data.content).toContain('Body 229'); expect(refreshed.data.content).toContain('synthetic-image');
        visibleFiles(refreshed.data.content, 1);

        expect(await inline.allows({ messageId: 'request', openId: 'owner', deviceId: 'device', threadId: 'thread', epoch: 'epoch', generation: 1 }, finalId)).toBe(true);
        expect(await inline.allows({ messageId: 'request', openId: 'owner', deviceId: 'device', threadId: 'thread', epoch: 'epoch', generation: 1 }, 'request')).toBe(false);
        handler.onOutputFileAction = vi.fn(async (_owner, card) => card === finalId ? 'File retrieval accepted.' : 'Unavailable');
        const panel = JSON.parse(final.data.content).body.elements.find((e: any) => e.element_id === 'output_files_inline');
        const get = panel.elements.find((e: any) => e.behaviors?.[0]?.value.action === 'output_file').behaviors[0].value;
        expect(await handler.handleCardAction({ operator: { open_id: 'owner' }, context: { open_message_id: finalId }, action: { value: get } })).toMatchObject({ toast: { content: 'File retrieval accepted.' } });

        const all = creates.concat(mockClient.im.message.patch.mock.calls).map(([v]: any) => v.data.content).join('');
        for (let i = 0; i < 230; i++) expect(all).toContain(`Body ${i}`);
        expect(creates.every(([v]: any) => !v.data.content.includes('File ready'))).toBe(true);
        const before = creates.length; await inline.refresh('device', 'request'); expect(mockClient.im.message.create).toHaveBeenCalledTimes(before);
      } finally { await inline.destroy(); home.mockRestore(); await fs.rm(root, { recursive: true, force: true }); }
    });
    it('binds the actual final body page when a previously longer stream leaves surplus cards', async () => {
      const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'inline-short-final-')));
      let count = 0; mockClient.im.message.create.mockImplementation(async () => ({ code: 0, data: { message_id: `chain-${++count}` } }));
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      const inline = new InlineFileCards(path.join(root, 'journal'), { owns: async () => true,
        rows: () => [{ messageId: 'request', openId: 'owner', deviceId: 'device', threadId: 'thread', epoch: 'epoch', id: 'a'.repeat(64), name: 'report.csv', generation: 1, status: 'Ready', op: 'get' }],
        patch: (id, content) => handler.patchInlineOutputCard(id, content) }); handler.inlineFiles = inline;
      try {
        const actual = (await handler.sendStreamingStart('owner'))!;
        await inline.admit({ messageId: 'request', rootId: actual, openId: 'owner', deviceId: 'device', epoch: 'epoch', threadId: 'thread' });
        await handler.updateStreamingMessage(actual, Array.from({ length: 230 }, (_, i) => ({ tag: 'markdown', content: `Streaming ${i}` })), 'owner');
        expect(count).toBeGreaterThan(1);
        expect(await handler.finalizeStreamingMessage(actual, [{ tag: 'markdown', content: 'Short final body' }], undefined, 'owner')).toBe(true);
        expect(await inline.allows({ messageId: 'request', openId: 'owner', deviceId: 'device', threadId: 'thread', epoch: 'epoch', generation: 1 }, actual)).toBe(true);
        expect(await inline.allows({ messageId: 'request', openId: 'owner', deviceId: 'device', threadId: 'thread', epoch: 'epoch', generation: 1 }, `chain-${count}`)).toBe(false);
        const patch = mockClient.im.message.patch.mock.calls.filter(([p]: any) => p.path.message_id === actual).at(-1)![0];
        expect(patch.data.content).toContain('Short final body'); expect(patch.data.content).toContain('output_files_inline');
      } finally { await inline.destroy(); await fs.rm(root, { recursive: true, force: true }); }
    });
    it('requires the actual callback context card ID for file pagination', async () => {
      handler.onInlineFilePage = vi.fn(async () => 'File list updated.');
      const value = { action: 'output_page', id: 'a'.repeat(64), page: 1 };
      const bad = await handler.handleCardAction({ operator: { open_id: 'owner' }, action: { value }, open_message_id: 'forged-top-level' });
      expect(bad?.toast.content).toContain('unavailable'); expect(handler.onInlineFilePage).not.toHaveBeenCalled();
      const good = await handler.handleCardAction({ operator: { open_id: 'owner' }, action: { value }, context: { open_message_id: 'actual-card' } });
      expect(good?.toast.content).toContain('updated'); expect(handler.onInlineFilePage).toHaveBeenCalledWith('owner', 'actual-card', value);
    });
  });

  describe('finalizeStreamingMessage', () => {
    it.each([true, false])('keeps body content on the completion page after streaming (%s metadata)', async withMetadata => {
      const cards = new Map<string, any[]>();
      let created = 0;
      mockClient.im.message.patch.mockImplementation(async ({ path, data }: any) => {
        cards.set(path.message_id, JSON.parse(data.content).body.elements);
        return {};
      });
      mockClient.im.message.create.mockImplementation(async ({ data }: any) => {
        const id = `continuation-${++created}`;
        cards.set(id, JSON.parse(data.content).body.elements);
        return { data: { message_id: id } };
      });
      const body = Array.from({ length: 257 }, (_, i) => ({ tag: 'markdown', content: `Body ${i}` }));
      const threads = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, name: `thread-${i}`, status: 'idle' as const }));
      const metadata = withMetadata ? { backend: 'codex', model: 'model-a', modelSource: 'reported' as const, effortSource: 'unknown' as const } : undefined;
      expect(await handler.updateStreamingMessage('root', body, 'owner', 'thread-0', '/work/project',
        { source: 'tool', text: 'Running command' })).toBe(true);
      expect(cards.size).toBe(2);
      expect(await handler.finalizeStreamingMessage('root', body, undefined, 'owner', '/work/project', 'thread-0',
        threads, 't0', undefined, metadata)).toBe(true);
      const finalPages = [...cards.values()];
      const completion = finalPages.filter(page => page.some(element => element.content?.includes('Completed')));
      expect(completion).toHaveLength(1);
      expect(completion[0].some(element => element.content === 'Body 256')).toBe(true);
      expect(JSON.stringify(completion[0])).toContain('switch_thread');
      expect(finalPages.flat().filter(element => /^Body \d+$/.test(element.content ?? ''))).toEqual(body);
      for (const page of finalPages) {
        expect((handler as any).countTaggedNodes(page)).toBeLessThanOrEqual(180);
        expect(countCardTables(page)).toBeLessThanOrEqual(CARD_TABLE_LIMIT);
        expect(JSON.stringify(page)).not.toContain('Running command');
      }
      await (handler as any).refreshThreadSwitchButtons(`continuation-${created}`, 't1');
      expect(cards.get(`continuation-${created}`)?.some(element => element.content === 'Body 256')).toBe(true);
    });

    it.each([0, 190])('keeps completion metadata with the final thread controls and preserves it on refresh (%s elements)', async count => {
      mockClient.im.message.patch.mockResolvedValue({});
      let continuation = 0;
      mockClient.im.message.create.mockImplementation(async () => ({ data: { message_id: `continuation-${++continuation}` } }));
      const threads = [{ id: 't1', name: 'default', status: 'idle' as const }, { id: 't2', name: 'thread-2', status: 'idle' as const }];
      const metadata = { backend: 'codex', model: 'model-a', modelSource: 'reported' as const, reasoningEffort: 'high', effortSource: 'reported' as const };
      await handler.finalizeStreamingMessage('metadata-card', Array.from({ length: count }, () => ({ tag: 'markdown', content: 'Body' })),
        undefined, 'owner', '/workspace/project', 'default', threads, 't1', undefined, metadata);
      const bodies = [...mockClient.im.message.patch.mock.calls, ...mockClient.im.message.create.mock.calls]
        .map(([request]) => JSON.parse(request.data.content).body.elements);
      expect(bodies.flat().filter(element => element.content?.includes('Model: model-a'))).toHaveLength(1);
      const last = bodies.at(-1);
      const note = last.findIndex(element => element.content?.includes('Completed'));
      const model = last.findIndex(element => element.content?.includes('Model: model-a'));
      const controls = last.findIndex(element => element.tag === 'column_set');
      expect(note).toBeGreaterThanOrEqual(0);
      expect(model).toBe(note + 1);
      expect(controls).toBeGreaterThan(model);
      const lastCard = continuation ? `continuation-${continuation}` : 'metadata-card';
      await (handler as any).refreshThreadSwitchButtons(lastCard, 't2');
      const refreshed = JSON.parse(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content).body.elements;
      expect(refreshed.filter(element => element.content?.includes('Model: model-a'))).toHaveLength(1);
      expect(refreshed.some(element => element.content?.includes('Completed'))).toBe(true);
    });

    it('should finalize message within limit', async () => {
      mockClient.im.message.patch.mockResolvedValue({});

      const elements = [{ tag: 'markdown', content: 'Final content' }];
      const result = await handler.finalizeStreamingMessage('msg_123', elements, 'ABC123', 'ou_user_123');

      expect(result).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledWith({
        path: { message_id: 'msg_123' },
        data: {
          content: JSON.stringify({
            schema: '2.0',
            header: { template: 'green', title: { tag: 'plain_text', content: 'Thread · Completed' } },
            body: {
              elements: [
                { tag: 'markdown', content: '🧵 **Resolving thread...**' },
                { tag: 'hr' },
                {
                  tag: 'markdown',
                  content: 'Final content'
                },
                {
                  tag: 'markdown',
                  content: '✅ Completed · Session: ABC123'
                }
              ]
            }
          })
        }
      });
    });

    it('renders skipped-before-admission separately from the ordinary failure footer', async () => {
      mockClient.im.message.patch.mockResolvedValue({});
      expect(await handler.finalizeStreamingMessage('skipped-card', [{ tag: 'markdown', content: 'Skipped result' }],
        undefined, 'owner', undefined, undefined, undefined, undefined, undefined, undefined, false, { skippedBeforeAdmission: true })).toBe(true);
      let content = mockClient.im.message.patch.mock.calls.at(-1)[0].data.content;
      expect(content).toContain('⏭️ Skipped without execution');
      expect(content).not.toContain('❌ Failed');

      expect(await handler.finalizeStreamingMessage('failed-card', [{ tag: 'markdown', content: 'Ordinary failure' }],
        undefined, 'owner', undefined, undefined, undefined, undefined, undefined, undefined, false)).toBe(true);
      content = mockClient.im.message.patch.mock.calls.at(-1)[0].data.content;
      expect(content).toContain('❌ Failed');
      expect(content).not.toContain('Skipped without execution');
    });

    const finalElements = (count: number) => Array.from({ length: count }, (_, i) => ({
      tag: 'markdown', content: `Fixture row ${i}: ${'a'.repeat(400)}`,
    }));

    it.each([[30, 0], [190, 1]])('delivers all %i final elements once and in order', async (count, continuations) => {
      mockClient.im.message.patch.mockResolvedValue({});
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'msg_456' } });
      const elements = finalElements(count);

      expect(await handler.finalizeStreamingMessage('msg_123', elements, 'ABC123', 'ou_user_123')).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(1);
      expect(mockClient.im.message.create).toHaveBeenCalledTimes(continuations);
      const requests = [...mockClient.im.message.patch.mock.calls, ...mockClient.im.message.create.mock.calls];
      const delivered = requests.flatMap(([request]) => JSON.parse(request.data.content).body.elements);
      expect(delivered.filter(element => element.content?.startsWith('Fixture row '))).toEqual(elements);
      for (const [request] of mockClient.im.message.create.mock.calls) {
        expect(request.data.receive_id).toBe('ou_user_123');
      }
    });

    it('does not send an overflow card without a recipient', async () => {
      mockClient.im.message.patch.mockResolvedValue({});
      expect(await handler.finalizeStreamingMessage('msg_123', finalElements(190))).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(1);
      expect(mockClient.im.message.create).not.toHaveBeenCalled();
    });

    it('should return false when patch fails', async () => {
      mockClient.im.message.patch.mockRejectedValue(new Error('API Error'));

      const result = await handler.finalizeStreamingMessage('msg_123', []);

      expect(result).toBe(false);
    });

    it('reports incomplete finalization when the continuation has no message receipt', async () => {
      mockClient.im.message.patch.mockResolvedValue({});
      mockClient.im.message.create.mockResolvedValue({ data: {} });
      expect(await handler.finalizeStreamingMessage('msg_123', finalElements(190), 'ABC', 'ou_1')).toBe(false);
      expect(mockClient.im.message.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('finalizeStreamingMessage after streaming updates', () => {
    // Helper: generate elements that exceed the 180-node limit
    const makeElements = (count: number) => {
      const elements = [];
      for (let i = 0; i < count; i++) {
        elements.push({ tag: 'markdown', content: 'line ' + i });
      }
      return elements;
    };

    it('finalizes only changed cards when the earlier chunks stay unchanged', async () => {
      mockClient.im.message.patch.mockResolvedValue({});
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'msg_cont_1' } });

      // Step 1: First update: fits in one message (< 180 elements)
      await handler.updateStreamingMessage('msg_123', makeElements(10), 'ou_user_123');

      // Second update: exceeds limit, creates continuation message
      await handler.updateStreamingMessage('msg_123', makeElements(190), 'ou_user_123');

      // At this point, chain = ['msg_123', 'msg_cont_1']

      // Reset mocks to track only finalize calls
      mockClient.im.message.patch.mockClear();
      mockClient.im.message.create.mockClear();

      // Step 2: Finalize with same element count (no new content added)
      await handler.finalizeStreamingMessage('msg_123', makeElements(190), 'ABC123', 'ou_user_123');

      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(1);
      expect(mockClient.im.message.patch).toHaveBeenCalledWith(expect.objectContaining({
        path: { message_id: 'msg_cont_1' },
      }));

      // Should NOT create any new messages (chain already covers all chunks)
      expect(mockClient.im.message.create).not.toHaveBeenCalled();
    });

    it('should not create duplicate continuation messages when chunk boundaries shift', async () => {
      mockClient.im.message.patch.mockResolvedValue({});
      mockClient.im.message.create
        .mockResolvedValueOnce({ data: { message_id: 'msg_cont_1' } })
        .mockResolvedValueOnce({ data: { message_id: 'msg_cont_2' } })
        .mockResolvedValueOnce({ data: { message_id: 'msg_unexpected' } });

      // Step 1: Stream content that creates a 3-message chain.
      await handler.updateStreamingMessage('msg_123', makeElements(10), 'ou_user_123');
      await handler.updateStreamingMessage('msg_123', makeElements(190), 'ou_user_123');
      await handler.updateStreamingMessage('msg_123', makeElements(370), 'ou_user_123');

      // chain = ['msg_123', 'msg_cont_1', 'msg_cont_2']

      mockClient.im.message.patch.mockClear();
      mockClient.im.message.create.mockClear();

      // Step 2: Finalize - should reuse existing chain, not create new messages
      await handler.finalizeStreamingMessage('msg_123', makeElements(370), 'ABC123', 'ou_user_123');

      // Should NOT create any new continuation messages
      expect(mockClient.im.message.create).not.toHaveBeenCalled();

      // Only the tail receives the completion note.
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(1);
      expect(mockClient.im.message.patch).toHaveBeenCalledWith(expect.objectContaining({
        path: { message_id: 'msg_cont_2' },
      }));
    });

    it('should handle finalize when new content extends beyond existing chain', async () => {
      mockClient.im.message.patch.mockResolvedValue({});
      mockClient.im.message.create
        .mockResolvedValueOnce({ data: { message_id: 'msg_cont_1' } })  // from update
        .mockResolvedValueOnce({ data: { message_id: 'msg_cont_2' } }); // from finalize

      // Step 1: Stream creates 2-message chain (190 elements > 180 limit)
      await handler.updateStreamingMessage('msg_123', makeElements(190), 'ou_user_123');
      // chain = ['msg_123', 'msg_cont_1']

      mockClient.im.message.patch.mockClear();
      mockClient.im.message.create.mockClear();
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'msg_cont_2' } });

      // Step 2: Finalize with MORE content that needs a 3rd message (370 elements > 2 chunks)
      await handler.finalizeStreamingMessage('msg_123', makeElements(370), 'ABC123', 'ou_user_123');

      // Should only create 1 new message (the 3rd chunk), not recreate existing ones
      expect(mockClient.im.message.create).toHaveBeenCalledTimes(1);

      // The previous tail changes; the unchanged first card is skipped.
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(1);
    });
  });

  describe('streaming card update cost', () => {
    it.each([
      { elements: 190, cards: 2 },
      { elements: 8700, cards: 50 },
    ])('patches only the changed tail in a $cards-card reply', async ({ elements: count, cards }) => {
      let nextCard = 0;
      mockClient.im.message.patch.mockResolvedValue({});
      mockClient.im.message.create.mockImplementation(async () => ({ data: { message_id: `continuation-${++nextCard}` } }));
      const elements = Array.from({ length: count }, (_, index) => ({ tag: 'markdown', content: `line ${index}` }));
      await handler.updateStreamingMessage('root', elements, 'user-1');
      expect(nextCard + 1).toBe(cards);
      const lastCard = `continuation-${nextCard}`;
      mockClient.im.message.patch.mockClear();
      mockClient.im.message.create.mockClear();

      elements[elements.length - 1] = { tag: 'markdown', content: 'Updated tail' };
      await handler.updateStreamingMessage('root', elements, 'user-1');
      await handler.updateStreamingMessage('root', elements, 'user-1');

      expect(mockClient.im.message.patch).toHaveBeenCalledOnce();
      expect(mockClient.im.message.patch).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: lastCard } }));
      expect(mockClient.im.message.create).not.toHaveBeenCalled();

      // Earlier content may change during finalization or layout changes.
      mockClient.im.message.patch.mockClear();
      elements[0] = { tag: 'markdown', content: 'Updated first card' };
      await handler.updateStreamingMessage('root', elements, 'user-1');
      expect(mockClient.im.message.patch).toHaveBeenCalledOnce();
      expect(mockClient.im.message.patch).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: 'root' } }));
    });

    it('retries a failed patch instead of treating its content as delivered', async () => {
      const elements = [{ tag: 'markdown', content: 'Original' }];
      await handler.updateStreamingMessage('root', elements, 'user-1');
      mockClient.im.message.patch.mockClear();
      mockClient.im.message.patch.mockRejectedValueOnce(new Error('Temporary failure')).mockResolvedValue({});
      const changed = [{ tag: 'markdown', content: 'Changed' }];

      expect(await handler.updateStreamingMessage('root', changed, 'user-1')).toBe(false);
      expect(await handler.updateStreamingMessage('root', changed, 'user-1')).toBe(true);
      await handler.updateStreamingMessage('root', changed, 'user-1');
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(2);
    });

    it('retries a missing continuation before creating later chunks', async () => {
      const elements = Array.from({ length: 370 }, (_, index) => ({ tag: 'markdown', content: `line ${index}` }));
      mockClient.im.message.create.mockRejectedValueOnce(new Error('Temporary failure'))
        .mockResolvedValueOnce({ data: { message_id: 'second' } })
        .mockResolvedValueOnce({ data: { message_id: 'third' } });
      expect(await handler.updateStreamingMessage('root', elements, 'user-1')).toBe(false);
      expect(mockClient.im.message.create).toHaveBeenCalledOnce();
      expect(await handler.updateStreamingMessage('root', elements, 'user-1')).toBe(true);

      mockClient.im.message.patch.mockClear();
      elements[elements.length - 1] = { tag: 'markdown', content: 'Updated tail' };
      await handler.updateStreamingMessage('root', elements, 'user-1');
      expect(mockClient.im.message.patch).toHaveBeenCalledOnce();
      expect(mockClient.im.message.patch).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: 'third' } }));
    });
  });

  describe('queue confirmation cards', () => {
    function prepareAction() {
      (handler as any).store.getCardThread('card-1').canSteer = true;
      mockBindingManager.getUserDevices.mockResolvedValue([{ deviceId: 'device-1' }]);
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockConnectionHub.supportsQueueStarted.mockReturnValue(true);
      mockConnectionHub.sendToDevice.mockResolvedValue(true);
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      handler.deviceLabel = () => 'Laptop';
    }

    function receive(success: boolean, queueReceipt?: unknown, current = () => true) {
      const { messageId } = mockConnectionHub.sendToDevice.mock.calls[0][1];
      return handler.deliverQueueReceipt(messageId, 'ou_123', 'device-1', 't1', { success, queueReceipt }, current);
    }

    it.each([
      ['steer', 'codex', undefined, 'Update accepted'],
      ['steer', 'claude', undefined, 'Update sent'],
      ['steer', 'agy', { status: 'submitted' }, 'Update sent'],
      ['confirm', 'opencode', { status: 'queued', position: 2, paused: false }, 'Queued · Position 2'],
      ['cancel', 'pi', { status: 'cancelled' }, 'Cancelled'],
    ] as const)('updates the original %s card in place for %s', async (action, backend, receipt, title) => {
      prepareAction();
      handler.setCardSource('card-1', 'ou_123', 'device-1');
      const queue = { id: 'q-1', threadId: 't1', threadName: 'thread-3', backend, canSteer: action === 'steer',
        preview: 'Private prompt', cwd: 'private-directory', pendingCount: 1, expiresAt: Date.now() + 60_000 };
      const onDelivered = vi.fn();
      expect(await handler.finalizeStreamingMessage('card-1', [], undefined, 'ou_123', undefined, undefined,
        undefined, 't1', queue, undefined, false, { onDelivered })).toBe(true);
      expect(onDelivered).toHaveBeenCalledWith(['card-1'], 'card-1');
      mockClient.im.message.patch.mockClear();
      expect(await handler.sendQueueActionFromCardAction('ou_123', action, 'q-1', 't1', 'card-1')).toBe('sent');
      expect(await receive(true, receipt)).toBe(true);
      expect(await receive(true, receipt)).toBe(true);
      expect(mockClient.im.message.create).not.toHaveBeenCalled();
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(2);
      for (const [req] of mockClient.im.message.patch.mock.calls) {
        expect(req.path.message_id).toBe('card-1');
        expect(req.data.content).toContain('thread-3 · Laptop');
        expect(req.data.content).not.toMatch(/Private prompt|private-directory|device-1|queue_steer|queue_confirm|Device:/);
      }
      const card = JSON.parse(mockClient.im.message.patch.mock.calls[1][0].data.content);
      expect(card.header.title.content).toBe(title);
      expect(mockConnectionHub.sendToDevice).toHaveBeenCalledOnce();
    });

    it('serializes an early receipt behind the pending card and joins duplicate replies', async () => {
      prepareAction();
      let release!: () => void;
      mockClient.im.message.patch.mockReturnValueOnce(new Promise(resolve => {
        release = () => resolve({ code: 0 });
      }));
      const clicked = handler.sendQueueActionFromCardAction('ou_123', 'steer', 'q-1', 't1', 'card-1');
      await vi.waitFor(() => expect(mockClient.im.message.patch).toHaveBeenCalledOnce());
      const first = receive(true, { status: 'accepted' });
      const second = receive(true, { status: 'accepted' });
      await Promise.resolve();
      expect(mockClient.im.message.patch).toHaveBeenCalledOnce();
      release();
      expect(await Promise.all([clicked, first, second])).toEqual(['sent', true, true]);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(2);
      expect(mockClient.im.message.patch.mock.calls[1][0].data.content).toContain('Update accepted');
      expect(mockClient.im.message.create).not.toHaveBeenCalled();
    });

    it('never overwrites a fast execution start with a late confirmation', async () => {
      prepareAction();
      await handler.sendQueueActionFromCardAction('ou_123', 'confirm', 'q-1', 't1', 'card-1');
      await handler.markQueueCardStarted('card-1');
      expect(await receive(true, { status: 'queued', position: 1, paused: false })).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(2);
      expect(mockClient.im.message.patch.mock.calls[1][0].data.content).toContain('Task started');
      expect(mockClient.im.message.create).not.toHaveBeenCalled();
    });

    it.each(['nonzero', 'throw', 'missing'])('sends one safe fallback for a %s final patch result', async failure => {
      prepareAction();
      await handler.sendQueueActionFromCardAction('ou_123', 'steer', 'q-1', 't1', 'card-1');
      if (failure === 'throw') mockClient.im.message.patch.mockRejectedValueOnce(new Error('Private reason'));
      else mockClient.im.message.patch.mockResolvedValueOnce(failure === 'nonzero' ? { code: 4 } : {});
      mockClient.im.message.create.mockResolvedValue({ code: 0, data: { message_id: 'text' } });
      expect(await receive(false, { status: 'unknown', detail: 'Private error' })).toBe(true);
      expect(await receive(false, { status: 'unknown' })).toBe(true);
      expect(mockClient.im.message.create).toHaveBeenCalledOnce();
      const { data } = mockClient.im.message.create.mock.calls[0][0];
      expect(data).toMatchObject({ receive_id: 'ou_123', msg_type: 'text' });
      expect(JSON.parse(data.content).text).toBe('Delivery unconfirmed\nCheck the original task before resending.\nLaptop');
      expect(mockConnectionHub.sendToDevice).toHaveBeenCalledOnce();
    });

    it('allows redelivery of an undelivered receipt without resending the instruction', async () => {
      prepareAction();
      await handler.sendQueueActionFromCardAction('ou_123', 'cancel', 'q-1', 't1', 'card-1');
      mockClient.im.message.patch.mockResolvedValueOnce({ code: 4 });
      mockClient.im.message.create.mockResolvedValueOnce({ code: 5 });
      expect(await receive(true)).toBe(false);
      expect(await receive(true)).toBe(true);
      expect(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content).toContain('Cancelled');
      expect(mockConnectionHub.sendToDevice).toHaveBeenCalledOnce();
    });

    it.each(['route', 'binding', 'socket'])('drops the fallback when the %s changed during patch', async change => {
      prepareAction();
      await handler.sendQueueActionFromCardAction('ou_123', 'steer', 'q-1', 't1', 'card-1');
      let current = true;
      mockClient.im.message.patch.mockImplementationOnce(async () => {
        if (change === 'route') (handler as any).store.getCardThread('card-1').queueId = 'different';
        if (change === 'binding') mockBindingManager.getCardThreadEpoch.mockReturnValue('different');
        if (change === 'socket') current = false;
        return { code: 4 };
      });
      expect(await receive(true, { status: 'accepted' }, () => current)).toBe(false);
      expect(mockClient.im.message.create).not.toHaveBeenCalled();
    });

    it.each([
      ['codex', true, true],
      ['codex', false, false],
      ['codex', undefined, false],
      ['codex', 'true', false],
      ['agy', true, true],
      ['claude', true, true],
      ['claude', undefined, false],
      ['agy', false, false],
      ['pi', true, false],
    ])('offers current-turn instructions only for eligible cards (%s, %s)', (backend, canSteer, eligible) => {
      const elements = (handler as any).createQueueConfirmationElements({
        id: 'q-1', threadId: 't1', threadName: 'Thread', backend, canSteer,
        preview: 'Change the scope', cwd: os.tmpdir(), pendingCount: 0, expiresAt: Date.now() + 60_000,
      });
      const buttons = elements.at(-1).columns.map((column: any) => column.elements[0]);
      expect(buttons.map((button: any) => button.text.content)).toEqual(eligible
        ? ['Add to queue', 'Add to current turn', 'Cancel'] : ['Add to queue', 'Cancel']);
      if (eligible) expect(buttons[1].behaviors).toEqual([
        { type: 'callback', value: { action: 'queue_steer', queueId: 'q-1', threadId: 't1' } },
      ]);
    });

    it('should use Card 2.0 column_set buttons instead of the unsupported action container', () => {
      const elements = (handler as any).createQueueConfirmationElements({
        id: 'queue-1',
        threadId: 'thread-1',
        threadName: 'thread-1',
        backend: 'codex',
        cwd: path.join(os.tmpdir(), 'project_[draft]'),
        pendingCount: 0,
        preview: 'queued *command* <at id="all">',
        expiresAt: Date.UTC(2026, 1, 3, 4, 5),
      });

      const buttonLayout = elements.find((element: any) => element.tag === 'column_set');
      const preview = elements.find((element: any) => element.tag === 'markdown' && !element.text_size);
      const details = elements.find((element: any) => element.tag === 'markdown' && element.text_size === 'notation');
      expect(preview.content).toBe('**queued \\*command\\* \\<at id="all"\\>**');
      expect(preview.content).not.toContain('<at id="all">');
      expect(details.content).toContain("<text_tag color='orange'>Awaiting confirmation</text_tag>");
      expect(details.content).toContain('Queued: 0');
      expect(details.content).toContain('Directory: `');
      expect(details.content).toContain('project\\_\\[draft\\]');
      expect(details.content).toContain('Expires 2026-02-03 04:05:00 UTC');
      expect(buttonLayout).toMatchObject({
        tag: 'column_set',
        columns: [
          {
            tag: 'column',
            elements: [{
              tag: 'button',
              text: { content: 'Add to queue' },
              type: 'primary',
              behaviors: [{ type: 'callback', value: { action: 'queue_confirm', queueId: 'queue-1', threadId: 'thread-1' } }],
            }],
          },
          {
            tag: 'column',
            elements: [{
              tag: 'button',
              text: { content: 'Cancel' },
              type: 'default',
              behaviors: [{ type: 'callback', value: { action: 'queue_cancel', queueId: 'queue-1', threadId: 'thread-1' } }],
            }],
          },
        ],
      });
      expect(elements.some((element: any) => element.tag === 'action')).toBe(false);
    });

    it('does not present malformed queue metadata as an empty queue or valid expiry', () => {
      const elements = (handler as any).createQueueConfirmationElements({
        id: 'queue-unknown', threadId: 'thread-1', threadName: 'Thread', backend: 'codex',
        cwd: path.join(os.tmpdir(), 'project'), pendingCount: undefined, preview: 'Review changes', expiresAt: NaN,
      });
      const details = elements.find((element: any) => element.text_size === 'notation').content;
      expect(details).toContain('Queued: Unknown');
      expect(details).toContain('Unknown time (UTC)');
      expect(details).not.toContain('Queued: 0');
    });
  });

  describe('concurrent update serialization', () => {
    // Helper: generate elements that exceed the 180-node limit
    const makeElements = (count: number) => {
      const elements = [];
      for (let i = 0; i < count; i++) {
        elements.push({ tag: 'markdown', content: 'line ' + i });
      }
      return elements;
    };

    it('should not create duplicate continuation messages when updates are concurrent', async () => {
      let created!: () => void;
      const started = new Promise<void>(resolve => { created = resolve; });
      let release!: (value: unknown) => void;
      const response = new Promise(resolve => { release = resolve; });
      mockClient.im.message.patch.mockResolvedValue({});
      mockClient.im.message.create.mockImplementation(() => {
        created();
        return response;
      });

      // Fire two concurrent updates that both exceed the element limit (190 > 180)
      // Without serialization, both will try to create a continuation message
      const update1 = handler.updateStreamingMessage('msg_123', makeElements(190), 'ou_user_123');
      const update2 = handler.updateStreamingMessage('msg_123', makeElements(195), 'ou_user_123');

      await started;
      release({ data: { message_id: 'continuation' } });
      expect(await Promise.all([update1, update2])).toEqual([true, true]);

      // With serialization, only ONE continuation message should be created
      // The second call should see the chain already has 2 entries and just update
      expect(mockClient.im.message.create).toHaveBeenCalledTimes(1);
    });

    it('should serialize finalize after pending update completes', async () => {
      let patchStarted!: () => void;
      const started = new Promise<void>(resolve => { patchStarted = resolve; });
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      mockClient.im.message.patch.mockResolvedValue({}).mockImplementationOnce(async () => {
        patchStarted();
        await pending;
        return {};
      });
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'msg_cont_1' } });

      // Start an update that will be slow (patch takes time)
      const elements = [{ tag: 'markdown', content: 'Short content' }];
      const updatePromise = handler.updateStreamingMessage('msg_123', elements, 'ou_user_123');
      await started;

      // Immediately fire finalize while update is still pending
      const finalizePromise = handler.finalizeStreamingMessage('msg_123', elements, 'ABC123', 'ou_user_123');

      try {
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(mockClient.im.message.patch).toHaveBeenCalledOnce();
      } finally {
        release();
      }

      expect(await Promise.all([updatePromise, finalizePromise])).toEqual([true, true]);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(2);
    });
  });

  describe('splitTextIntoChunks', () => {
    it('should return single chunk for short text', () => {
      const chunks = (handler as any).splitTextIntoChunks('Short message', 4000);

      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toBe('Short message');
    });

    it('should split at newline boundaries when possible', () => {
      const lines = Array(100).fill('Line of text with some content here').join('\n');
      const chunks = (handler as any).splitTextIntoChunks(lines, 500);

      expect(chunks.length).toBeGreaterThan(1);
      // Verify no chunk exceeds limit
      chunks.forEach((chunk: string) => {
        expect(chunk.length).toBeLessThanOrEqual(500);
      });
    });

    it('should split at space boundaries when no newlines near limit', () => {
      const text = 'word '.repeat(1000); // Many words
      const chunks = (handler as any).splitTextIntoChunks(text, 100);

      expect(chunks.length).toBeGreaterThan(1);
      chunks.forEach((chunk: string) => {
        expect(chunk.length).toBeLessThanOrEqual(100);
      });
    });

    it('should hard split when no good boundary found', () => {
      const text = 'a'.repeat(1000);
      const chunks = (handler as any).splitTextIntoChunks(text, 300);

      expect(chunks.length).toBeGreaterThan(1);
      // All chunks except last should be at or near max length
      for (let i = 0; i < chunks.length - 1; i++) {
        expect(chunks[i].length).toBeLessThanOrEqual(300);
        expect(chunks[i].length).toBeGreaterThan(200); // Should be close to limit
      }
    });

    it('should handle text exactly at limit', () => {
      const text = 'a'.repeat(4000);
      const chunks = (handler as any).splitTextIntoChunks(text, 4000);

      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toBe(text);
    });

    it('should handle empty text', () => {
      const chunks = (handler as any).splitTextIntoChunks('', 4000);

      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toBe('');
    });
  });

  describe('splitElementsIntoChunks', () => {
    it.each([180, 181])('enforces the %i-node boundary including nested button text', total => {
      const nested = Array.from({ length: 45 }, (_, index) => ({
        tag: 'column_set', element_id: `nested_${index}`, columns: [{
          tag: 'column', elements: [{ tag: 'button', text: { tag: 'plain_text', content: `Action ${index}` } }],
        }],
      }));
      const body = [...nested, ...(total === 181 ? [{ tag: 'markdown', content: 'Overflow' }] : [])];
      expect((handler as any).countTaggedNodes(body)).toBe(total);
      expect((handler as any).checkIfElementsNeedSplitting(body)).toBe(total === 181);
      const pages = (handler as any).splitElementsIntoChunks(body);
      expect(pages).toHaveLength(total === 180 ? 1 : 2);
      for (const page of pages) expect((handler as any).countTaggedNodes(page)).toBeLessThanOrEqual(180);
      for (const element of body) expect(pages.flat().filter(item => item === element)).toHaveLength(1);
    });

    it('keeps 4 KiB worker excerpts atomic within node, size and table budgets', () => {
      (handler as any).CARD_DATA_SIZE_LIMIT = 16000;
      (handler as any).CARD_SIZE_BUFFER = 2000;
      const summary = 'x'.repeat(4096 - 'Verified conclusion'.length) + 'Verified conclusion';
      const workers = Array.from({ length: 5 }, (_, index) => createDelegationProgressElements({
        taskId: `worker-${index}`, ordinal: index + 1, backend: 'codex', phase: 'succeeded',
        startedAt: 0, finishedAt: 1, summary, activeToolCount: 0, events: [], hiddenEventCount: 0,
      }));
      const chunks = (handler as any).splitElementsIntoChunks(workers.flat());
      expect(chunks.length).toBeGreaterThan(1);
      for (const group of workers) {
        const pages = chunks.filter((chunk: any[]) => chunk.some(element => element.element_id === group[0].element_id));
        expect(pages).toHaveLength(1);
        expect(pages[0].filter((element: any) => group.some(item => item.element_id === element.element_id))).toEqual(group);
      }
      expect(JSON.stringify(chunks).match(/Verified conclusion/g)).toHaveLength(workers.length);
      for (const chunk of chunks) {
        expect((handler as any).countTaggedNodes(chunk)).toBeLessThanOrEqual(180);
        expect(countCardTables(chunk)).toBeLessThanOrEqual(CARD_TABLE_LIMIT);
        expect(JSON.stringify({ schema: '2.0', body: { elements: chunk } }).length).toBeLessThan(14000);
      }
    });

    it('moves a complete final worker group with the completion block', () => {
      const group = createDelegationProgressElements({ taskId: 'worker', ordinal: 1, backend: 'agy', phase: 'succeeded',
        startedAt: Date.now(), summary: 'Worker result', activeToolCount: 0, events: [], hiddenEventCount: 0 });
      const footer = [{ tag: 'markdown', content: 'Completed' }, ...Array.from({ length: 30 }, () => ({ tag: 'hr' }))];
      const prefix = Array.from({ length: 160 }, () => ({ tag: 'markdown', content: 'Body' }));
      const chunks = (handler as any).splitElementsIntoChunks([...prefix, ...group, ...footer], [], footer, undefined, true);
      expect(chunks.at(-1).filter((item: any) => group.includes(item))).toEqual(group);
      expect(chunks.at(-1).filter((item: any) => footer.includes(item))).toEqual(footer);
      for (const chunk of chunks) expect((handler as any).countTaggedNodes(chunk)).toBeLessThanOrEqual(180);
    });

    it.each(['nodes', 'size', 'tables'])('respects %s limits when a final body group cannot share the completion block', limit => {
      const item = (content: string) => ({ tag: 'markdown', content });
      const body = limit === 'nodes' ? { tag: 'column', elements: Array.from({ length: 150 }, () => item('Body')) }
        : item(limit === 'size' ? 'x'.repeat(1500) : ('| A |\n| --- |\n| B |\n\n').repeat(3));
      const footer = limit === 'nodes' ? Array.from({ length: 35 }, () => item('Footer'))
        : [item(limit === 'size' ? 'f'.repeat(500) : '| Footer |\n| --- |\n| Value |\n')];
      if (limit === 'size') {
        (handler as any).CARD_DATA_SIZE_LIMIT = 2100;
        (handler as any).CARD_SIZE_BUFFER = 100;
      }
      const chunks = (handler as any).splitElementsIntoChunks([body, ...footer], [], footer, undefined, true);
      expect(chunks).toHaveLength(2);
      expect(chunks.flat().filter((entry: any) => entry === body)).toHaveLength(1);
      expect(chunks.at(-1).filter((entry: any) => footer.includes(entry))).toEqual(footer);
      for (const chunk of chunks) {
        expect((handler as any).countTaggedNodes(chunk)).toBeLessThanOrEqual(180);
        expect(countCardTables(chunk)).toBeLessThanOrEqual(CARD_TABLE_LIMIT);
        expect(JSON.stringify({ schema: '2.0', body: { elements: chunk } }).length)
          .toBeLessThan((handler as any).CARD_DATA_SIZE_LIMIT - (handler as any).CARD_SIZE_BUFFER);
      }
    });

    it('packs each worker header, visible body, metadata and diagnostics together', () => {
      const table = '| A | B |\n| --- | --- |\n| 1 | 2 |\n';
      const worker = (ordinal: number) => createDelegationProgressElements({
        taskId: `worker-${ordinal}`, ordinal, backend: 'claude', phase: 'succeeded', startedAt: Date.now(),
        summary: (table + '\n').repeat(3), activeToolCount: 0, events: [], hiddenEventCount: 0,
      });
      const workers = [worker(1), worker(2), worker(3)];
      const elements = [{ tag: 'markdown', content: 'Coordinator introduction\n\n' + table }, ...workers.flat(),
        { tag: 'markdown', content: 'Coordinator conclusion' }];
      const chunks = (handler as any).splitElementsIntoChunks(elements);
      expect(chunks.length).toBeGreaterThan(1);
      for (const group of workers) {
        const card = chunks.find((chunk: any[]) => chunk.some(element => element.element_id === group[0].element_id));
        expect(card.filter((element: any) => group.some(item => item.element_id === element.element_id))).toEqual(group);
      }
      for (const card of chunks) expect(countCardTables(card)).toBeLessThanOrEqual(3);
      expect(JSON.stringify(chunks)).toContain('Coordinator conclusion');
    });

    it('reserves native worker layout nodes before splitting at an element limit', () => {
      const group = createDelegationProgressElements({ taskId: 'worker', ordinal: 1, backend: 'agy', phase: 'text',
        startedAt: Date.now(), latestText: 'Current output', activeToolCount: 0, events: [], hiddenEventCount: 0 });
      const prefix = Array.from({ length: 174 }, () => ({ tag: 'markdown', content: 'Existing content' }));
      const chunks = (handler as any).splitElementsIntoChunks([...prefix, ...group]);
      expect(chunks.length).toBeGreaterThan(1);
      const card = chunks.find((chunk: any[]) => chunk.some(element => element.element_id === 'dw_1_header'));
      expect(card.filter((element: any) => element.element_id?.startsWith('dw_1_'))).toEqual(group);
    });

    it('should return single chunk for small number of elements', () => {
      const elements = [
        { tag: 'markdown', content: 'Hello' },
        { tag: 'markdown', content: 'World' },
      ];

      const chunks = (handler as any).splitElementsIntoChunks(elements);

      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toEqual(elements);
    });

    it('should split when element count exceeds CARD_ELEMENT_LIMIT (180)', () => {
      // Create 200 elements to exceed the new conservative limit of 180
      const elements = Array.from({ length: 200 }, (_, i) => ({
        tag: 'markdown',
        content: `Element ${i}`,
      }));

      const chunks = (handler as any).splitElementsIntoChunks(elements);

      // Should be split into multiple chunks
      expect(chunks.length).toBeGreaterThan(1);

      // Continuation indicators must fit inside the recursive node budget.
      chunks.forEach((chunk: any[]) => {
        expect((handler as any).countTaggedNodes(chunk)).toBeLessThanOrEqual(180);
      });

      // Count original elements (excluding continuation indicators)
      const totalOriginalElements = chunks.reduce((sum: number, chunk: any[]) => {
        const originalElements = chunk.filter((el: any) =>
          !el.content?.includes('Continued from previous') &&
          !el.content?.includes('Continued in next message')
        );
        return sum + originalElements.length;
      }, 0);
      expect(totalOriginalElements).toBe(200);
    });

    it('should split when JSON size exceeds CARD_DATA_SIZE_LIMIT', () => {
      // Create elements with large content
      // Each element ~500KB, to easily exceed the 2.9MB limit
      const largeContent = 'x'.repeat(500000);
      const elements = Array.from({ length: 10 }, (_, i) => ({
        tag: 'markdown',
        content: largeContent,
      }));

      const chunks = (handler as any).splitElementsIntoChunks(elements);

      // Should be split due to size limit
      expect(chunks.length).toBeGreaterThan(1);

      // Each chunk's JSON should not exceed limit (with buffer)
      chunks.forEach((chunk: any[]) => {
        const cardData = {
          schema: '2.0',
          body: { elements: chunk },
        };
        const jsonSize = JSON.stringify(cardData).length;
        // Should be less than 2.9MB (buffer for safety)
        expect(jsonSize).toBeLessThan(2900000);
      });
    });

    it('should handle mix of different element types', () => {
      const elements = [
        { tag: 'markdown', content: 'Text 1' },
        { tag: 'hr' },
        { tag: 'markdown', content: 'Text 2' },
        { tag: 'hr' },
      ];

      const chunks = (handler as any).splitElementsIntoChunks(elements);

      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toEqual(elements);
    });

    it('should handle empty elements array', () => {
      const elements: any[] = [];

      const chunks = (handler as any).splitElementsIntoChunks(elements);

      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toEqual([]);
    });

    it('should add continuation indicators between chunks', () => {
      // Create 250 elements to force splitting
      const elements = Array.from({ length: 250 }, (_, i) => ({
        tag: 'markdown',
        content: `Element ${i}`,
      }));

      const chunks = (handler as any).splitElementsIntoChunks(elements);

      expect(chunks.length).toBeGreaterThan(1);

      // First chunk should have continuation indicator at the end
      const firstChunk = chunks[0];
      const lastElement = firstChunk[firstChunk.length - 1];
      expect(lastElement.tag).toBe('markdown');
      expect(lastElement.content).toContain('Continued in next message');

      // Middle chunks should have indicators at both ends
      if (chunks.length > 2) {
        const middleChunk = chunks[1];
        const firstElement = middleChunk[0];
        const lastElementMiddle = middleChunk[middleChunk.length - 1];
        expect(firstElement.tag).toBe('markdown');
        expect(firstElement.content).toContain('Continued from previous');
        expect(lastElementMiddle.tag).toBe('markdown');
        expect(lastElementMiddle.content).toContain('Continued in next message');
      }

      // Last chunk should only have indicator at the start
      const lastChunk = chunks[chunks.length - 1];
      const firstElementLast = lastChunk[0];
      expect(firstElementLast.tag).toBe('markdown');
      expect(firstElementLast.content).toContain('Continued from previous');
    });

    it('should repeat the normal card header before each continuation indicator', () => {
      const elements = Array.from({ length: 250 }, (_, i) => ({
        tag: 'markdown',
        content: `Element ${i}`,
      }));
      const headerElements = [
        { tag: 'markdown', content: '🧵 **thread-2**  ·  📂 `/workspace/remote-cli`' },
        { tag: 'hr' },
      ];

      const chunks = (handler as any).splitElementsIntoChunks(elements, headerElements);
      const continuation = chunks[1];

      expect(continuation.slice(0, 2)).toEqual(headerElements);
      expect(continuation[2]).toEqual(expect.objectContaining({
        tag: 'markdown',
        content: expect.stringContaining('Continued from previous message'),
      }));
      expect(continuation.reduce(
        (total: number, element: any) => total + (handler as any).countTaggedNodes(element),
        0,
      )).toBeLessThanOrEqual(180);
    });
  });

  describe('createContinuationCard', () => {
    it('should create a new card message with continuation elements', async () => {
      const openId = 'test_open_id';
      const elements = [
        { tag: 'markdown', content: 'Continuation content' },
      ];

      mockClient.im.message.create.mockResolvedValue({
        data: { message_id: 'msg_new_123' },
      });

      const messageId = await (handler as any).createContinuationCard(openId, elements);

      expect(messageId).toBe('msg_new_123');
      expect(mockClient.im.message.create).toHaveBeenCalledWith({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: openId,
          msg_type: 'interactive',
          content: expect.stringContaining('"schema":"2.0"'),
        },
      });

      // Verify the content includes the elements
      const createCall = mockClient.im.message.create.mock.calls[0][0];
      const content = JSON.parse(createCall.data.content);
      expect(content.body.elements).toEqual(elements);
    });

    it('should return null on error', async () => {
      const openId = 'test_open_id';
      const elements = [{ tag: 'markdown', content: 'Test' }];

      mockClient.im.message.create.mockRejectedValue(new Error('Network error'));

      const messageId = await (handler as any).createContinuationCard(openId, elements);

      expect(messageId).toBeNull();
    });
  });

  describe('updateStreamingMessage with chunking', () => {
    it('should create continuation cards when elements exceed limit', async () => {
      const messageId = 'msg_original';
      const openId = 'test_open_id';

      // Create 250 elements to exceed limit
      const elements = Array.from({ length: 250 }, (_, i) => ({
        tag: 'markdown',
        content: `Element ${i}`,
      }));

      mockClient.im.message.patch.mockResolvedValue({ data: {} });
      mockClient.im.message.create.mockResolvedValue({
        data: { message_id: 'msg_continuation_1' },
      });

      const result = await handler.updateStreamingMessage(messageId, elements, openId, 'thread-2', '/workspace/project');

      expect(result).toBe(true);

      // Should update the original message
      expect(mockClient.im.message.patch).toHaveBeenCalled();
      expect(JSON.parse(mockClient.im.message.patch.mock.calls[0][0].data.content).body.elements[0]).toEqual({
        tag: 'markdown', content: '🧵 **thread-2**  ·  📂 `/workspace/project`',
      });

      // Should create at least one continuation card
      expect(mockClient.im.message.create).toHaveBeenCalled();

      const createRequest = mockClient.im.message.create.mock.calls[0][0];
      const continuationElements = JSON.parse(createRequest.data.content).body.elements;
      expect(continuationElements.slice(0, 3)).toEqual([
        { tag: 'markdown', content: '🧵 **thread-2**  ·  📂 `/workspace/project`' },
        { tag: 'hr' },
        expect.objectContaining({ content: expect.stringContaining('Continued from previous message') }),
      ]);
    });

    it('should not create continuation cards for small element arrays', async () => {
      const messageId = 'msg_small';
      const openId = 'test_open_id';
      const elements = [
        { tag: 'markdown', content: 'Small content' },
      ];

      mockClient.im.message.patch.mockResolvedValue({ data: {} });

      const result = await handler.updateStreamingMessage(messageId, elements, openId);

      expect(result).toBe(true);
      expect(mockClient.im.message.patch).toHaveBeenCalled();
      expect(mockClient.im.message.create).not.toHaveBeenCalled();
    });
  });

  describe('finalizeStreamingMessage with chunking', () => {
    beforeEach(() => {
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'device' });
      mockBindingManager.getUserDevices.mockResolvedValue([{ deviceId: 'device' }]);
    });
    const getRows = (elements: any[]) => elements.filter(element => element.tag === 'column_set'
      && element.columns?.some(column => ['switch_thread', 'new_thread'].includes(column.elements?.[0]?.behaviors?.[0]?.value?.action)));
    const getButtons = (elements: any[]) => getRows(elements)
      .flatMap(row => row.columns)
      .map(column => column.elements[0]);

    it('delivers directly visible thread controls with every existing callback and no folding panel', async () => {
      const threads = [
        { id: 'default-id', name: 'default', status: 'idle' as const },
        { id: 'review-id', name: 'review', status: 'idle' as const },
      ];
      await handler.finalizeStreamingMessage('card', [{ tag: 'markdown', content: 'Answer' }], undefined,
        'owner', '/workspace/project', 'default', threads, 'default-id');
      const card = JSON.parse(mockClient.im.message.patch.mock.calls[0][0].data.content);
      expect(card.schema).toBe('2.0');
      expect(card.body.elements.some(element => element.tag === 'collapsible_panel')).toBe(false);
      expect(getRows(card.body.elements)).toHaveLength(1);
      expect(card.body.elements).toContainEqual({ tag: 'markdown', content: 'Answer' });
      expect(getButtons(card.body.elements).map(button => button.behaviors[0].value)).toEqual([
        { action: 'switch_thread', threadId: 'default-id', threadName: 'default' },
        { action: 'switch_thread', threadId: 'review-id', threadName: 'review' },
        { action: 'new_thread' },
      ]);
      expect(card.body.elements).toContainEqual({ tag: 'markdown', content: '📍 **Reply from:** default · project' });
      expect(JSON.stringify(getRows(card.body.elements))).not.toMatch(/thread_controls|thread_selector|Show threads|Hide threads|Input target unchanged/);
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(1);
      expect(mockClient.im.message.create).not.toHaveBeenCalled();
    });

    it('routes new text to the non-default target from an actual generated button', async () => {
      let active = { threadId: 'default-id', threadName: 'default' };
      handler.setOnResolveActiveThread(async () => active);
      handler.onCardSwitchThread = vi.fn(async (_owner, _cardId, threadId, threadName) => { active = { threadId, threadName }; });
      const threads = [
        { id: 'default-id', name: 'default', status: 'idle' as const },
        { id: 'review-id', name: 'review', status: 'idle' as const },
      ];
      await handler.finalizeStreamingMessage('card', [{ tag: 'markdown', content: 'Original answer' }], undefined, 'owner', '/workspace/project', 'default', threads, 'default-id');
      const original = JSON.parse(mockClient.im.message.patch.mock.calls[0][0].data.content).body.elements;
      const callback = getButtons(original)[1].behaviors[0].value;
      const result = await handler.handleCardAction({ operator: { open_id: 'owner' }, context: { open_message_id: 'card' },
        action: { value: callback } });
      expect(result).toEqual({ toast: { type: 'success', content: 'Switched to: review' } });
      await vi.waitFor(() => expect(mockClient.im.message.patch).toHaveBeenCalledTimes(2));
      const refreshed = JSON.parse(mockClient.im.message.patch.mock.calls[1][0].data.content).body.elements;
      expect(refreshed.some(element => element.tag === 'collapsible_panel')).toBe(false);
      expect(getButtons(refreshed)).toHaveLength(3);
      expect(refreshed).toContainEqual({ tag: 'markdown', content: 'Original answer' });
      expect(getButtons(refreshed)[1]).toMatchObject({ type: 'primary', text: { content: '✓ review' } });
      expect(refreshed).toContainEqual({ tag: 'markdown', content: '📍 **Reply from:** default · project\n**New messages at last update:** review' });
      mockBindingManager.getUserBinding.mockResolvedValue({ openId: 'owner', devices: [{ deviceId: 'device' }] });
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'device' });
      mockBindingManager.getUserDevices.mockResolvedValue([{ deviceId: 'device' }]);
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockConnectionHub.sendToDevice.mockResolvedValue(true);
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'next-card' } });
      await (handler as any).handleMessageEvent({ sender: { sender_id: { open_id: 'owner' } }, message: {
        message_type: 'text', message_id: 'new-message', content: JSON.stringify({ text: 'Continue review' }),
      } });
      expect(mockConnectionHub.sendToDevice).toHaveBeenCalledWith('device', expect.objectContaining({
        threadId: 'review-id', content: 'Continue review',
      }));
    });

    it('preserves visible button rows through text fallback and later refresh', async () => {
      mockClient.im.message.patch.mockRejectedValueOnce({ code: 230099,
        msg: 'Failed to create card content, ext=ErrCode: 11310; ErrMsg: card table number over limit; ErrorValue: table;' })
        .mockResolvedValue({});
      await handler.finalizeStreamingMessage('card', [{ tag: 'markdown', content: '**Conclusion**' }], undefined,
        'owner', '/workspace/project', 'default', [
          { id: 'default-id', name: 'default', status: 'idle' },
          { id: 'review-id', name: 'review', status: 'idle' },
        ], 'default-id');
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(2);
      const initial = JSON.parse(mockClient.im.message.patch.mock.calls[0][0].data.content).body.elements;
      const fallback = JSON.parse(mockClient.im.message.patch.mock.calls[1][0].data.content).body.elements;
      expect(getRows(fallback)).toEqual(getRows(initial));
      expect(getButtons(fallback)).toHaveLength(3);
      expect(fallback.some((element: any) => element.content?.includes('Conclusion'))).toBe(true);
      await (handler as any).refreshThreadSwitchButtons('card', 'review-id');
      const refreshed = JSON.parse(mockClient.im.message.patch.mock.calls[2][0].data.content).body.elements;
      expect(refreshed.some(element => element.tag === 'collapsible_panel')).toBe(false);
      expect(getButtons(refreshed)).toHaveLength(3);
      expect(refreshed.some(element => element.content?.includes('Reply from:'))).toBe(true);
      expect(getButtons(refreshed)[1].behaviors[0].value).toEqual({ action: 'switch_thread', threadId: 'review-id', threadName: 'review' });
      expect(refreshed.some((element: any) => element.content?.includes('Conclusion'))).toBe(true);
    });

    it.each([179, 180])('budgets visible thread buttons and a future Worker error in a %i-node final card', async total => {
      const delivered = new Map<string, any[]>();
      mockClient.im.message.patch.mockImplementation(async ({ path, data }) => {
        delivered.set(path.message_id, JSON.parse(data.content).body.elements); return {};
      });
      mockClient.im.message.create.mockImplementation(async ({ data }) => {
        delivered.set('last-card', JSON.parse(data.content).body.elements); return { data: { message_id: 'last-card' } };
      });
      const send = vi.fn(async () => true);
      const cards = new WorkerContextCards({ ownsDevice: async () => true, available: () => true, send,
        refresh: (card, root) => handler.refreshWorkerContextCard(card, root) });
      handler.workerContexts = cards;
      const id = cards.register({ openId: 'owner', deviceId: 'device', threadId: 't0', laneId: 'lane', generation: 1 })!;
      const control = workerContextControl(id);
      const threads = Array.from({ length: 20 }, (_, index) => ({ id: `t${index}`, name: `thread-${index + 1}`, status: 'idle' as const }));
      const controls = (handler as any).createThreadSwitchElements(threads, 't0', 'thread-1 · project');
      const prefix = Array.from({ length: total - 4 - (handler as any).countTaggedNodes(controls)
        - (handler as any).countTaggedNodes(control) }, (_, index) => ({ tag: 'markdown', content: `Body ${index}` }));
      const body = [...prefix, { tag: 'markdown', content: 'Final conclusion' }, control];
      const finalBody = [...(handler as any).createResponseHeaderElements('thread-1', '/workspace/project'),
        ...body, { tag: 'markdown', content: '✅ Completed' }, ...controls];
      expect((handler as any).countTaggedNodes(finalBody)).toBe(total);
      expect((handler as any).countTaggedNodes(finalBody, true)).toBe(total + 2);
      expect((handler as any).checkIfElementsNeedSplitting(finalBody)).toBe(total + 2 > 180);
      expect(await handler.finalizeStreamingMessage('root', body, undefined, 'owner', '/workspace/project', 'thread-1', threads, 't0')).toBe(true);
      expect(mockClient.im.message.create.mock.calls.length).toBe(1);
      const allElements = [...delivered.values()].flat();
      expect(getButtons(allElements)).toHaveLength(21);
      expect(getButtons(allElements).at(-1).disabled).toBe(true);
      expect((handler as any).countTaggedNodes(getRows(allElements))).toBeGreaterThan(11);
      expect(getRows(allElements)).toHaveLength(7);
      expect(allElements.some(element => element.element_id === 'thread_controls')).toBe(false);
      expect(allElements.filter(element => element.content === 'Final conclusion')).toHaveLength(1);
      const workerCard = [...delivered].find(([, elements]) => JSON.stringify(elements).includes(id))![0];
      await cards.click('owner', id, workerCard);
      await cards.resolve('device', { messageId: send.mock.calls[0][1].messageId, success: false });
      await (handler as any).refreshThreadSwitchButtons(workerCard, 't1');
      for (const page of delivered.values()) expect((handler as any).countTaggedNodes(page)).toBeLessThanOrEqual(180);
      const refreshed = delivered.get(workerCard)!;
      expect(JSON.stringify(refreshed)).toContain('Retry clear context');
      expect(JSON.stringify(refreshed)).toContain('Could not clear Worker context');
      expect(getButtons(refreshed)).toHaveLength(21);
      expect(refreshed.some(element => element.element_id === 'thread_controls')).toBe(false);
      expect((handler as any).countTaggedNodes(refreshed, true)).toBe((handler as any).countTaggedNodes(refreshed));
    });

    it.each(['thread-2', 'release-review'])('separates the reply owner %s from the selected thread', async (replyName) => {
      const threads = [
        { id: 't2', name: replyName, workspaceName: 'project-b', status: 'idle' as const },
        { id: 't3', name: 'thread-3', workspaceName: 'project-c', status: 'idle' as const },
      ];
      handler.setOnResolveActiveThread(async () => ({ threadId: 't3', threadName: 'thread-3' }));
      await handler.finalizeStreamingMessage('card-2', [], undefined, 'user', '/work/project-b', replyName, threads, 't2');

      const elements = JSON.parse(mockClient.im.message.patch.mock.calls[0][0].data.content).body.elements;
      expect(elements[0].content).toContain(replyName);
      expect(elements).toContainEqual({
        tag: 'markdown', content: `📍 **Reply from:** ${replyName} · project-b\n**New messages at last update:** thread-3`,
      });
      const buttons = getButtons(elements);
      expect(buttons[0]).toMatchObject({ type: 'default', disabled: false });
      expect(buttons[1]).toMatchObject({
        type: 'primary', disabled: false, text: { content: '✓ 3 · project-c' },
      });
      expect(buttons[0].text.content).toBe(`${replyName === 'thread-2' ? '2' : replyName} · project-b`);
    });

    it('highlights default for new messages even when replying to a different thread', async () => {
      handler.setOnResolveActiveThread(async () => undefined);
      const threads = [
        { id: 'td', name: 'default', status: 'idle' as const },
        { id: 't2', name: 'thread-2', workspaceName: 'project-b', status: 'idle' as const },
      ];
      await handler.finalizeStreamingMessage('card-2', [], undefined, 'user', undefined, undefined, threads, 't2');
      const elements = JSON.parse(mockClient.im.message.patch.mock.calls[0][0].data.content).body.elements;
      expect(elements).toContainEqual(expect.objectContaining({ content: '📍 **Reply from:** thread-2 · project-b\n**New messages at last update:** default' }));
      expect(getButtons(elements)[0]).toMatchObject({ type: 'primary', text: { content: '✓ default' } });
      expect(getButtons(elements)[1].type).toBe('default');
    });

    it('does not claim a different selection when the active thread is absent from the summary', async () => {
      handler.setOnResolveActiveThread(async () => ({ threadId: 'missing', threadName: 'thread-3' }));
      await handler.finalizeStreamingMessage('card', [], undefined, 'user', undefined, undefined, [
        { id: 'td', name: 'default', status: 'idle' },
      ], 'td');
      const elements = JSON.parse(mockClient.im.message.patch.mock.calls[0][0].data.content).body.elements;
      expect(getButtons(elements).every(button => button.type === 'default')).toBe(true);
    });

    it('keeps reply ownership fixed and updates only the clicked card', async () => {
      let active = { threadId: 't2', threadName: 'thread-2' };
      handler.setOnResolveActiveThread(async () => active);
      handler.onCardSwitchThread = vi.fn(async (_openId, _cardId, threadId, threadName) => {
        active = { threadId, threadName };
      });
      const threads = [
        { id: 't2', name: 'thread-2', status: 'idle' as const },
        { id: 't3', name: 'thread-3', status: 'idle' as const },
      ];
      await handler.finalizeStreamingMessage('older-card', [], undefined, 'user', '/work/project-b', 'thread-2', threads, 't2');
      active = { threadId: 't3', threadName: 'thread-3' };
      await handler.finalizeStreamingMessage('newer-card', [], undefined, 'user', '/work/project-c', 'thread-3', threads, 't3');
      mockClient.im.message.patch.mockClear();

      // The old card still highlights thread 2, but its button must allow selecting it again.
      const toast = await handler.handleCardAction({
        operator: { open_id: 'user' }, context: { open_message_id: 'older-card' },
        action: { value: { action: 'switch_thread', threadId: 't2', threadName: 'thread-2' } },
      });
      expect(toast).toEqual({ toast: { type: 'success', content: 'Switched to: thread-2' } });
      expect(active.threadId).toBe('t2');
      expect(mockClient.im.message.patch).toHaveBeenCalledTimes(1);
      expect(mockClient.im.message.patch.mock.calls[0][0].path.message_id).toBe('older-card');
      const elements = JSON.parse(mockClient.im.message.patch.mock.calls[0][0].data.content).body.elements;
      expect(elements).toContainEqual(expect.objectContaining({ content: '📍 **Reply from:** thread-2 · project-b' }));
      expect(getButtons(elements)[0]).toMatchObject({ type: 'primary', disabled: false });

      await handler.handleCardAction({
        operator: { open_id: 'user' }, context: { open_message_id: 'older-card' },
        action: { value: { action: 'switch_thread', threadId: 't3', threadName: 'thread-3' } },
      });
      await vi.waitFor(() => expect(mockClient.im.message.patch).toHaveBeenCalledTimes(2));
      const switched = JSON.parse(mockClient.im.message.patch.mock.calls[1][0].data.content).body.elements;
      expect(switched).toContainEqual(expect.objectContaining({ content: '📍 **Reply from:** thread-2 · project-b\n**New messages at last update:** thread-3' }));
      expect(getButtons(switched)[1]).toMatchObject({ type: 'primary', disabled: false });
    });

    it.each([11, 19, 20])('keeps compact response controls truthful with %s threads', count => {
      const threads = Array.from({ length: count }, (_, index) => ({
        id: `synthetic-${index}`, name: `thread-${index + 1}`, status: 'idle' as const,
      }));
      const elements = (handler as any).createThreadSwitchElements(threads, threads.at(-1)!.id);
      const buttons = getButtons(elements);
      expect(buttons.filter((button: any) => button.behaviors[0].value.action === 'switch_thread')).toHaveLength(count);
      expect(buttons.at(-1)).toMatchObject({ disabled: count === 20,
        text: { content: count === 20 ? '+ New (max)' : '+ New' } });
      expect(JSON.stringify(elements)).not.toContain('Showing 10 of');
      expect(buttons[count - 1]).toMatchObject({ type: 'primary', behaviors: [{ value: { action: 'switch_thread', threadId: threads[count - 1].id } }] });
      expect((handler as any).countTaggedNodes(elements)).toBeLessThanOrEqual(180);
    });

    it('routes the eleventh and twentieth reply-card buttons through the switch authority', async () => {
      const threads = Array.from({ length: 20 }, (_, index) => ({
        id: `target-${index}`, name: index === 0 ? 'default' : `thread-${index + 1}`,
        workspaceName: 'w'.repeat(100), status: 'idle' as const,
      }));
      handler.onCardSwitchThread = vi.fn(async () => {});
      await handler.finalizeStreamingMessage('switch-card', [], undefined, 'owner', undefined, 'default', threads, threads[0].id);
      const elements = JSON.parse(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content).body.elements;
      const buttons = getButtons(elements);
      expect(buttons).toHaveLength(21);
      expect((handler as any).countTaggedNodes(elements)).toBeLessThanOrEqual(180);
      for (const index of [10, 19]) {
        const value = buttons[index].behaviors[0].value;
        expect(value.threadId).toBe(threads[index].id);
        await handler.handleCardAction({ operator: { open_id: 'owner' }, context: { open_message_id: 'switch-card' }, action: { value } });
        expect(handler.onCardSwitchThread).toHaveBeenLastCalledWith('owner', 'switch-card', threads[index].id, threads[index].name, undefined);
      }
    });

    it('keeps all thread controls together at a continuation boundary and after switching', async () => {
      const threads = Array.from({ length: 20 }, (_, index) => ({
        id: `t${index}`, name: `thread-${index + 1}`, status: 'idle' as const,
      }));
      const content = Array.from({ length: 165 }, () => ({ tag: 'markdown', content: 'Result' }));
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'last-card' } });
      await handler.finalizeStreamingMessage('first-card', content, undefined, 'user', '/work/project', 'thread-1', threads, 't0');
      const first = JSON.parse(mockClient.im.message.patch.mock.calls[0][0].data.content).body.elements;
      expect(getButtons(first)).toHaveLength(0);
      expect(first.some((element: any) => element.content?.includes('Reply from:'))).toBe(false);
      const last = JSON.parse(mockClient.im.message.create.mock.calls[0][0].data.content).body.elements;
      expect(last).toContainEqual(expect.objectContaining({ content: '📍 **Reply from:** thread-1 · project' }));
      expect(getButtons(last)).toHaveLength(21);
      expect(getButtons(last).at(-1)).toMatchObject({ disabled: true, text: { content: '+ New (max)' } });

      mockClient.im.message.patch.mockClear();
      await (handler as any).refreshThreadSwitchButtons('last-card', 't1');
      const refreshed = JSON.parse(mockClient.im.message.patch.mock.calls[0][0].data.content).body.elements;
      expect(refreshed.filter((element: any) => element.content?.includes('Reply from:'))).toHaveLength(1);
      expect(getButtons(refreshed)).toHaveLength(21);
      expect(refreshed.reduce((count: number, element: any) => count + (handler as any).countTaggedNodes(element), 0)).toBeLessThanOrEqual(180);
    });

    it.each([
      ['claude', 'Claude'],
      ['agy', 'AGY'],
      ['codex', 'Codex'],
      ['opencode', 'OpenCode'],
      ['kimi', 'Kimi'],
      ['zcode', 'ZCode'],
      ['pi', 'Pi'],
      ['dsh', 'DSH'],
    ])('shows the %s backend label in thread switch buttons', (backend, label) => {
      const elements = (handler as any).createThreadSwitchElements([
        { id: 'thread-1', name: 'Thread 1', status: 'idle', backend },
      ], 'thread-1');

      expect(getButtons(elements)[0].text.content).toBe(`✓ Thread 1 · ${label}`);
    });

    it('shows the workspace name in thread switch buttons', () => {
      const elements = (handler as any).createThreadSwitchElements([
        {
          id: 'thread-1',
          name: 'Thread 1',
          status: 'idle',
          backend: 'codex',
          workspaceName: 'remote-cli',
        },
      ], 'thread-1');

      expect(getButtons(elements)[0].text.content)
        .toBe('✓ Thread 1 · remote-cli · Codex');
    });

    it('keeps legacy thread labels when the workspace name is absent', () => {
      const elements = (handler as any).createThreadSwitchElements([
        { id: 'thread-1', name: 'Thread 1', status: 'idle' },
      ]);

      expect(getButtons(elements)[0].text.content).toBe('Thread 1');
    });

    it('splits thread switch buttons into rows of at most three columns', () => {
      const threads = Array.from({ length: 7 }, (_, index) => ({
        id: `thread-${index + 1}`,
        name: `Thread ${index + 1}`,
        status: 'idle' as const,
      }));

      const elements = (handler as any).createThreadSwitchElements(threads, 'thread-1');
      const rows = getRows(elements);

      expect(rows.map((row: any) => row.columns.length)).toEqual([3, 3, 2]);
      const labels = rows.flatMap((row: any) => row.columns)
        .map((column: any) => column.elements[0].text.content);
      expect(labels).toEqual([
        '✓ Thread 1',
        'Thread 2',
        'Thread 3',
        'Thread 4',
        'Thread 5',
        'Thread 6',
        'Thread 7',
        '+ New',
      ]);
    });

    it('restores numeric order when an automatic thread name is reused', () => {
      const elements = (handler as any).createThreadSwitchElements([
        { id: 'default-id', name: 'default', status: 'idle' },
        { id: 'thread-3-id', name: 'thread-3', status: 'idle' },
        { id: 'thread-2-new-id', name: 'thread-2', status: 'idle' },
      ], 'thread-2-new-id');

      const buttons = getButtons(elements);

      expect(buttons.map((button: any) => button.text.content)).toEqual([
        'default',
        '✓ 2',
        '3',
        '+ New',
      ]);
      expect(buttons[1].behaviors[0].value.threadId).toBe('thread-2-new-id');
      expect(buttons[1].behaviors[0].value.threadName).toBe('thread-2');
    });

    it('sorts automatic names naturally without moving user-named thread positions', () => {
      const elements = (handler as any).createThreadSwitchElements([
        { id: 'default-id', name: 'default', status: 'idle' },
        { id: 'custom-a-id', name: 'feature', status: 'idle' },
        { id: 'thread-10-id', name: 'thread-10', status: 'idle' },
        { id: 'custom-b-id', name: 'review', status: 'idle' },
        { id: 'thread-2-id', name: 'thread-2', status: 'idle' },
      ]);

      const labels = getButtons(elements).map(button => button.text.content);

      expect(labels).toEqual(['default', 'feature', '2', 'review', '10', '+ New']);
    });

    it('should create continuation cards when finalized elements exceed limit', async () => {
      const messageId = 'msg_finalize';
      const openId = 'test_open_id';

      // Create 250 elements to exceed limit
      const elements = Array.from({ length: 250 }, (_, i) => ({
        tag: 'markdown',
        content: `Element ${i}`,
      }));

      mockClient.im.message.patch.mockResolvedValue({ data: {} });
      mockClient.im.message.create.mockResolvedValue({
        data: { message_id: 'msg_continuation_final' },
      });

      const result = await handler.finalizeStreamingMessage(
        messageId,
        elements,
        'abc123',
        openId,
        '/workspace/remote-cli',
        'thread-2',
      );

      expect(result).toBe(true);

      // Should update the original message
      expect(mockClient.im.message.patch).toHaveBeenCalled();

      // Should create continuation cards if needed
      // Note: The completion note adds one more element, so it should still trigger chunking
      expect(mockClient.im.message.create).toHaveBeenCalled();

      const createRequest = mockClient.im.message.create.mock.calls[0][0];
      const continuationElements = JSON.parse(createRequest.data.content).body.elements;
      expect(continuationElements.slice(0, 3)).toEqual([
        { tag: 'markdown', content: '🧵 **thread-2**  ·  📂 `/workspace/remote-cli`' },
        { tag: 'hr' },
        expect.objectContaining({ content: expect.stringContaining('Continued from previous message') }),
      ]);
    });

    it('refreshes only the final chunk after a multi-card response', async () => {
      const messageId = 'msg_finalize';
      const continuationMessageId = 'msg_continuation_final';
      const openId = 'test_open_id';
      const elements = Array.from({ length: 250 }, (_, index) => ({
        tag: 'markdown',
        content: `Element ${index}`,
      }));
      const threads = [
        { id: 'thread-1', name: 'Thread 1' },
        { id: 'thread-2', name: 'Thread 2' },
      ];

      mockClient.im.message.patch.mockResolvedValue({ data: {} });
      mockClient.im.message.create.mockResolvedValue({
        data: { message_id: continuationMessageId },
      });

      await handler.finalizeStreamingMessage(messageId, elements, undefined, openId, undefined, undefined, threads, 'thread-1');
      mockClient.im.message.patch.mockClear();

      await (handler as any).refreshThreadSwitchButtons(continuationMessageId, 'thread-2');

      expect(mockClient.im.message.patch).toHaveBeenCalledWith(expect.objectContaining({
        path: { message_id: continuationMessageId },
      }));

      const request = mockClient.im.message.patch.mock.calls[0][0];
      const refreshedElements = JSON.parse(request.data.content).body.elements;
      const taggedNodeCount = refreshedElements.reduce(
        (total: number, element: any) => total + (handler as any).countTaggedNodes(element),
        0,
      );
      expect(taggedNodeCount).toBeLessThanOrEqual(180);
      expect(JSON.stringify(refreshedElements)).not.toContain('Element 0');
      expect(JSON.stringify(refreshedElements)).toContain('Element 249');
    });
  });

  describe('Recursive tagged node counting', () => {
    it('should count simple top-level elements', () => {
      const handler = new FeishuLongConnHandler({
        appId: 'test_app_id',
        appSecret: 'test_secret',
        store: {} as any,
      });
      const elements = [
        { tag: 'markdown', content: 'Hello' },
        { tag: 'markdown', content: 'World' },
      ];

      // Access private method via any cast for testing
      const count = (handler as any).countTaggedNodes(elements[0]) + (handler as any).countTaggedNodes(elements[1]);
      expect(count).toBe(2);
    });

    it('should count nested elements in containers', () => {
      const handler = new FeishuLongConnHandler({
        appId: 'test_app_id',
        appSecret: 'test_secret',
        store: {} as any,
      });
      const element = {
        tag: 'div',
        elements: [
          { tag: 'markdown', content: 'Text 1' },
          { tag: 'markdown', content: 'Text 2' },
          {
            tag: 'action',
            actions: [
              { tag: 'button', text: { tag: 'plain_text', content: 'Click' } },
            ],
          },
        ],
      };

      // Should count: div (1) + markdown (1) + markdown (1) + action (1) + button (1) + plain_text (1) = 6
      const count = (handler as any).countTaggedNodes(element);
      expect(count).toBe(6);
    });

    it('should count deeply nested elements', () => {
      const handler = new FeishuLongConnHandler({
        appId: 'test_app_id',
        appSecret: 'test_secret',
        store: {} as any,
      });
      const element = {
        tag: 'div',
        elements: [
          {
            tag: 'column_set',
            columns: [
              {
                tag: 'column',
                elements: [
                  { tag: 'markdown', content: 'Column 1' },
                  { tag: 'image', img_key: 'img_123' },
                ],
              },
              {
                tag: 'column',
                elements: [
                  { tag: 'markdown', content: 'Column 2' },
                ],
              },
            ],
          },
        ],
      };

      // Should count: div (1) + column_set (1) + column (1) + markdown (1) + image (1) + column (1) + markdown (1) = 7
      const count = (handler as any).countTaggedNodes(element);
      expect(count).toBe(7);
    });

    it('should count elements with text objects', () => {
      const handler = new FeishuLongConnHandler({
        appId: 'test_app_id',
        appSecret: 'test_secret',
        store: {} as any,
      });
      const element = {
        tag: 'button',
        text: { tag: 'plain_text', content: 'Click me' },
        type: 'primary',
      };

      // Should count: button (1) + plain_text (1) = 2
      const count = (handler as any).countTaggedNodes(element);
      expect(count).toBe(2);
    });

    it('should handle elements without tag property', () => {
      const handler = new FeishuLongConnHandler({
        appId: 'test_app_id',
        appSecret: 'test_secret',
        store: {} as any,
      });
      const element = {
        content: 'No tag here',
        nested: {
          data: 'Also no tag',
        },
      };

      const count = (handler as any).countTaggedNodes(element);
      expect(count).toBe(0);
    });
  });

  describe('Continuation card reuse and cleanup', () => {
    it('should reuse existing continuation cards on update', async () => {
      const messageId = 'msg_reuse';
      const openId = 'test_open_id';

      // First update: create 2 cards (original + 1 continuation) with 210 elements (exceeds 180 limit)
      const elements1 = Array.from({ length: 210 }, (_, i) => ({
        tag: 'markdown',
        content: `Element ${i}`,
      }));

      mockClient.im.message.patch.mockResolvedValue({ data: {} });
      mockClient.im.message.create.mockResolvedValue({
        data: { message_id: 'msg_continuation_1' },
      });

      await handler.updateStreamingMessage(messageId, elements1, openId);

      const createCallCount1 = mockClient.im.message.create.mock.calls.length;
      const patchCallCount1 = mockClient.im.message.patch.mock.calls.length;

      // Second update: grows to 220 elements but still reuses the same continuation card.
      const elements2 = Array.from({ length: 220 }, (_, i) => ({
        tag: 'markdown',
        content: `Updated ${i}`,
      }));

      await handler.updateStreamingMessage(messageId, elements2, openId);

      const createCallCount2 = mockClient.im.message.create.mock.calls.length;
      const patchCallCount2 = mockClient.im.message.patch.mock.calls.length;

      // Should NOT create new cards (reuse existing)
      expect(createCallCount2).toBe(createCallCount1);

      // Should patch both original and continuation card (2 more patches)
      expect(patchCallCount2).toBeGreaterThan(patchCallCount1);
    });

    it('should create additional continuation cards when needed', async () => {
      const messageId = 'msg_expand';
      const openId = 'test_open_id';

      // First update: 210 elements -> 2 cards (exceeds 180 limit)
      const elements1 = Array.from({ length: 210 }, (_, i) => ({
        tag: 'markdown',
        content: `Element ${i}`,
      }));

      mockClient.im.message.patch.mockResolvedValue({ data: {} });
      let continuationId = 1;
      mockClient.im.message.create.mockImplementation(() =>
        Promise.resolve({ data: { message_id: `msg_continuation_${continuationId++}` } })
      );

      await handler.updateStreamingMessage(messageId, elements1, openId);
      const createCallCount1 = mockClient.im.message.create.mock.calls.length;

      // Second update: 410 elements -> needs 3 cards (410 / 180 rounds up to 3)
      const elements2 = Array.from({ length: 410 }, (_, i) => ({
        tag: 'markdown',
        content: `More ${i}`,
      }));

      await handler.updateStreamingMessage(messageId, elements2, openId);
      const createCallCount2 = mockClient.im.message.create.mock.calls.length;

      // Should create 1 more card (createCallCount2 > createCallCount1)
      expect(createCallCount2).toBeGreaterThan(createCallCount1);
    });

    it('keeps the delivered continuation when a streaming reply shrinks to one card', async () => {
      const elements = Array.from({ length: 250 }, (_, i) => ({
        tag: 'markdown', content: `Element ${i}`,
      }));
      mockClient.im.message.patch.mockResolvedValue({ data: {} });
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'continuation' } });

      expect(await handler.updateStreamingMessage('root', elements, 'owner')).toBe(true);
      expect(mockClient.im.message.create).toHaveBeenCalledOnce();
      expect(await handler.updateStreamingMessage('root', [elements[0]], 'owner')).toBe(true);
      expect(mockClient.im.message.delete).not.toHaveBeenCalled();
    });
  });

  describe('parseMessageContent', () => {
    const parse = (messageType: string, rawContent: object) =>
      (handler as any).parseMessageContent({
        message_type: messageType,
        content: JSON.stringify(rawContent),
      });

    it('parses plain text message', () => {
      expect(parse('text', { text: 'hello world' })).toBe('hello world');
    });

    it('trims whitespace from plain text', () => {
      expect(parse('text', { text: '  hello  ' })).toBe('hello');
    });

    it('returns empty string for empty text message', () => {
      expect(parse('text', { text: '' })).toBe('');
    });

    it('parses post message with single paragraph', () => {
      const content = {
        zh_cn: {
          title: '',
          content: [[{ tag: 'text', text: 'hello world' }]],
        },
      };
      expect(parse('post', content)).toBe('hello world');
    });

    it('parses post message in direct format (no language wrapper)', () => {
      // This is the actual format received from Feishu message events
      const content = {
        title: '',
        content: [
          [{ tag: 'text', text: '做几件事：', style: [] }],
          [{ tag: 'text', text: '1. ', style: [] }, { tag: 'text', text: '全量测试', style: [] }],
          [{ tag: 'text', text: '2. ', style: [] }, { tag: 'text', text: '全量编译', style: [] }],
          [],
          [{ tag: 'text', text: '测试', style: [] }],
        ],
      };
      expect(parse('post', content)).toBe('做几件事：\n1. 全量测试\n2. 全量编译\n测试');
    });

    it('parses post message with multiple paragraphs joined by newline', () => {
      const content = {
        zh_cn: {
          title: '',
          content: [
            [{ tag: 'text', text: 'line one' }],
            [{ tag: 'text', text: 'line two' }],
          ],
        },
      };
      expect(parse('post', content)).toBe('line one\nline two');
    });

    it('ignores mention (at) nodes in post message', () => {
      const content = {
        zh_cn: {
          content: [
            [
              { tag: 'text', text: 'hello ' },
              { tag: 'at', user_id: 'ou_xxx', user_name: 'Bob' },
            ],
          ],
        },
      };
      expect(parse('post', content)).toBe('hello');
    });

    it('falls back to en_us block when zh_cn is absent', () => {
      const content = {
        en_us: {
          content: [[{ tag: 'text', text: 'hello en' }]],
        },
      };
      expect(parse('post', content)).toBe('hello en');
    });

    it('trims leading/trailing whitespace from post message', () => {
      const content = {
        zh_cn: {
          content: [[{ tag: 'text', text: '  spaced  ' }]],
        },
      };
      expect(parse('post', content)).toBe('spaced');
    });

    it('keeps text parsing unchanged when a post contains an image', () => {
      const content = {
        content: [[
          { tag: 'text', text: 'inspect this' },
          { tag: 'img', image_key: 'img_mixed_123' },
        ]],
      };
      expect(parse('post', content)).toBe('inspect this');
    });

    it('retains malformed embedded images for visible rejection instead of dropping them', () => {
      expect((handler as any).parsePostContent({ content: JSON.stringify({
        content: [[{ tag: 'text', text: 'inspect this' }, { tag: 'img' }]],
      }) })).toEqual({ content: 'inspect this', imageKeys: [''] });
    });

    it('returns empty string for malformed JSON', () => {
      expect(
        (handler as any).parseMessageContent({ message_type: 'text', content: 'not-json' })
      ).toBe('');
    });
  });

  describe('handleMessageEvent', () => {
    it.each([
      '/PrOxY', '/MACHINE', '/MaChInEs', '/CONTAINERS', '/SeArCh',
      '/VIEW', '/RePlAcE', '/RESTORE', '/Backups', '/CANCEL',
    ])('rejects retired text command %s before logging, binding, or forwarding its arguments', async command => {
      const sensitive = 'synthetic-sensitive-argument';
      const reply = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
      const route = vi.spyOn(handler as any, 'handleCommand');
      const regular = vi.spyOn(handler as any, 'handleRegularCommand');

      await (handler as any).handleMessageEvent({ sender: { sender_id: { open_id: 'owner' } },
        message: { message_id: 'retired', message_type: 'text',
          content: JSON.stringify({ text: command + ' ' + sensitive }) } });

      expect(reply).toHaveBeenCalledWith('retired', RETIRED_MACHINE_COMMAND_MESSAGE);
      expect(route).not.toHaveBeenCalled();
      expect(regular).not.toHaveBeenCalled();
      expect(mockBindingManager.getUserBinding).not.toHaveBeenCalled();
      expect(mockBindingManager.getActiveDevice).not.toHaveBeenCalled();
      expect(mockConnectionHub.sendToDevice).not.toHaveBeenCalled();
      const output = [console.log, console.info, console.warn, console.error].flatMap(log => vi.mocked(log).mock.calls);
      expect(JSON.stringify([...output, ...reply.mock.calls])).not.toContain(sensitive);
    });

    it('refuses retired commands at direct command, slash, and regular dispatch layers', async () => {
      const sensitive = 'synthetic-sensitive-argument';
      const reply = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleCommand('owner', 'direct-command', '/cancel ' + sensitive);
      await (handler as any).handleSlashCommandPassthrough('owner', 'direct-slash', '/restore ' + sensitive, '/restore');
      await (handler as any).handleRegularCommand('owner', 'direct-regular', '/replace ' + sensitive);

      expect(reply.mock.calls).toEqual([
        ['direct-command', RETIRED_MACHINE_COMMAND_MESSAGE],
        ['direct-slash', RETIRED_MACHINE_COMMAND_MESSAGE],
        ['direct-regular', RETIRED_MACHINE_COMMAND_MESSAGE],
      ]);
      expect(mockBindingManager.getUserBinding).not.toHaveBeenCalled();
      expect(mockBindingManager.getActiveDevice).not.toHaveBeenCalled();
      expect(mockConnectionHub.sendToDevice).not.toHaveBeenCalled();
      const output = [console.log, console.info, console.warn, console.error].flatMap(log => vi.mocked(log).mock.calls);
      expect(JSON.stringify([...output, ...reply.mock.calls])).not.toContain(sensitive);
    });

    it('refuses a stale interactive machine menu action without exposing its arguments', async () => {
      const sensitive = 'synthetic-sensitive-argument';
      (handler as any).commandMenus.set('stale-menu', {
        openId: 'owner', expires: Date.now() + 60_000, topLevel: false, devices: new Map(),
        menu: { click: async (_action: unknown, _form: unknown, _update: unknown, execute: (command: string) => Promise<void>) => {
          await execute('/SeArCh ' + sensitive);
        } },
      });

      const result = await handler.handleCardAction({ operator: { open_id: 'owner' }, context: { open_message_id: 'stale-menu' },
        action: { value: { action: 'command_menu', rev: 0, op: 'run' }, form_value: { pattern: sensitive } } });

      expect(result).toEqual({ toast: { type: 'error', content: RETIRED_MACHINE_COMMAND_MESSAGE } });
      expect(JSON.stringify(result)).not.toContain(sensitive);
      expect(mockBindingManager.getUserBinding).not.toHaveBeenCalled();
      expect(mockBindingManager.getActiveDevice).not.toHaveBeenCalled();
      expect(mockConnectionHub.isDeviceOnline).not.toHaveBeenCalled();
      expect(mockConnectionHub.sendToDevice).not.toHaveBeenCalled();
      const output = [console.log, console.info, console.warn, console.error].flatMap(log => vi.mocked(log).mock.calls);
      expect(JSON.stringify(output)).not.toContain(sensitive);
    });

    it('uploads generated images for card rendering', async () => {
      mockClient.im.image.create.mockResolvedValue({ image_key: 'img_generated_123' });

      await expect(handler.uploadImage(Buffer.from('image-data').toString('base64'), 'image/png'))
        .resolves.toBe('img_generated_123');

      expect(mockClient.im.image.create).toHaveBeenCalledWith({
        data: { image_type: 'message', image: Buffer.from('image-data') },
      });
    });

    it('rejects generated images larger than 2 MiB', async () => {
      await expect(handler.uploadImage(Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64'), 'image/png'))
        .resolves.toBeNull();
      expect(mockClient.im.image.create).not.toHaveBeenCalled();
    });

    it.each(['image', 'post'])('uses JPEG bytes for %s attachment MIME', async messageType => {
      const data = imageSamples['image/jpeg'];
      mockClient.im.messageResource.get.mockResolvedValue({ writeFile: (file: string) => fs.writeFile(file, Buffer.from(data, 'base64')) });
      const forward = vi.spyOn(handler as any, 'handleRegularCommand').mockResolvedValue(undefined);
      await (handler as any).handleMessageEvent({
        message: { message_id: 'synthetic-image', message_type: messageType,
          content: JSON.stringify(messageType === 'image' ? { image_key: 'synthetic-key' }
            : { content: [[{ tag: 'text', text: 'inspect' }, { tag: 'img', image_key: 'synthetic-key' }]] }) },
        sender: { sender_id: { open_id: 'synthetic-user' } },
      });
      expect(forward).toHaveBeenCalledOnce();
      expect(forward.mock.calls[0][6]).toEqual([{ type: 'image', data, mimeType: 'image/jpeg' }]);
    });

    it.each(Object.entries(imageSamples))('downloads supported %s without transcoding', async (mimeType, data) => {
      const writeFile = vi.fn((file: string) => fs.writeFile(file, Buffer.from(data, 'base64')));
      mockClient.im.messageResource.get.mockResolvedValue({ writeFile });
      expect(await (handler as any).downloadFeishuImage('synthetic-message', 'synthetic-image'))
        .toEqual({ type: 'image', data, mimeType });
      await expect(fs.access(writeFile.mock.calls[0][0])).rejects.toThrow();
    });

    it.each(['image', 'post'])('rejects empty, unknown or failed %s images without text-only dispatch', async messageType => {
      const forward = vi.spyOn(handler as any, 'handleRegularCommand').mockResolvedValue(undefined);
      const reply = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
      for (const payload of [Buffer.alloc(0), Buffer.from('not an image'), Buffer.from('89504e', 'hex'), null]) {
        const writeFile = vi.fn((file: string) => fs.writeFile(file, payload!));
        mockClient.im.messageResource.get.mockResolvedValue(payload === null ? null : { writeFile });
        await (handler as any).handleMessageEvent({
          message: { message_id: 'synthetic-invalid', message_type: messageType,
            content: JSON.stringify(messageType === 'image' ? { image_key: 'synthetic-key' }
              : { content: [[{ tag: 'text', text: 'do not send alone' }, { tag: 'img', image_key: 'synthetic-key' }]] }) },
          sender: { sender_id: { open_id: 'synthetic-user' } },
        });
        if (writeFile.mock.calls.length) await expect(fs.access(writeFile.mock.calls[0][0])).rejects.toThrow();
      }
      expect(forward).not.toHaveBeenCalled();
      expect(reply).toHaveBeenCalledTimes(4);
      expect(reply).toHaveBeenLastCalledWith('synthetic-invalid', expect.stringContaining('This message was not sent to the backend'));
    });

    it('downloads image resources through the SDK writeFile API', async () => {
      const imageData = Buffer.from(imageSamples['image/png'], 'base64');
      const writeFile = vi.fn().mockImplementation((filePath: string) => fs.writeFile(filePath, imageData));
      mockClient.im.messageResource.get.mockResolvedValue({ writeFile });

      const encoded = await (handler as any).downloadFeishuImage('msg_image_123', 'img_key_123');

      expect(encoded).toEqual({ type: 'image', data: imageData.toString('base64'), mimeType: 'image/png' });
      expect(writeFile).toHaveBeenCalledOnce();
      expect(mockClient.im.messageResource.get).toHaveBeenCalledWith({
        path: { message_id: 'msg_image_123', file_key: 'img_key_123' },
        params: { type: 'image' },
      });
      await expect(fs.access(writeFile.mock.calls[0][0])).rejects.toThrow();
    });

    it('forwards text and embedded post images in the same command', async () => {
      vi.spyOn(handler as any, 'downloadFeishuImage').mockResolvedValue({ type: 'image', data: imageSamples['image/png'], mimeType: 'image/png' });
      const handleRegularCommandSpy = vi.spyOn(handler as any, 'handleRegularCommand').mockResolvedValue(undefined);
      const data = {
        message: {
          message_type: 'post',
          content: JSON.stringify({
            content: [[
              { tag: 'text', text: 'Explain this diagram' },
              { tag: 'img', image_key: 'img_mixed_123' },
            ]],
          }),
          message_id: 'msg_post_123',
        },
        sender: { sender_id: { open_id: 'ou_123' } },
      };

      await (handler as any).handleMessageEvent(data);

      expect((handler as any).downloadFeishuImage).toHaveBeenCalledWith('msg_post_123', 'img_mixed_123');
      expect(handleRegularCommandSpy).toHaveBeenCalledWith(
        'ou_123',
        'msg_post_123',
        'Explain this diagram',
        undefined,
        false,
        undefined,
        [{ type: 'image', data: imageSamples['image/png'], mimeType: 'image/png' }],
        undefined,
        undefined,
        true, undefined, undefined
      );
    });

    it('rejects the whole wrapped post when one image download fails', async () => {
      vi.spyOn(handler as any, 'downloadFeishuImage')
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ type: 'image', data: imageSamples['image/png'], mimeType: 'image/png' });
      const handleRegularCommandSpy = vi.spyOn(handler as any, 'handleRegularCommand').mockResolvedValue(undefined);
      const reply = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
      const data = {
        message: {
          message_type: 'post',
          content: JSON.stringify({
            zh_cn: {
              content: [
                [{ tag: 'img', image_key: 'img_failed' }],
                [{ tag: 'img', image_key: 'img_available' }],
              ],
            },
          }),
          message_id: 'msg_post_images',
        },
        sender: { sender_id: { open_id: 'ou_123' } },
      };

      await (handler as any).handleMessageEvent(data);

      expect(handleRegularCommandSpy).not.toHaveBeenCalled();
      expect(reply).toHaveBeenCalledWith('msg_post_images', expect.stringContaining('Image not received'));
    });

    it('should ignore unsupported folder messages', async () => {
      const logSpy = vi.spyOn(console, 'log');
      const data = {
        message: { message_type: 'folder', content: '{}' },
        sender: { sender_id: { open_id: 'ou_123' } }
      };

      await (handler as any).handleMessageEvent(data);

      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Skipping message type: folder'));
    });

    it('should ignore empty content messages', async () => {
      const data = {
        message: { message_type: 'text', content: JSON.stringify({ text: '' }), message_id: 'msg_123' },
        sender: { sender_id: { open_id: 'ou_123' } }
      };

      const handleCommandSpy = vi.spyOn(handler as any, 'handleCommand');
      const handleRegularCommandSpy = vi.spyOn(handler as any, 'handleRegularCommand');

      await (handler as any).handleMessageEvent(data);

      expect(handleCommandSpy).not.toHaveBeenCalled();
      expect(handleRegularCommandSpy).not.toHaveBeenCalled();
    });

    it('should route commands starting with / to handleCommand', async () => {
      const data = {
        message: { message_type: 'text', content: JSON.stringify({ text: '/bind ABC' }), message_id: 'msg_123' },
        sender: { sender_id: { open_id: 'ou_123' } }
      };

      const handleCommandSpy = vi.spyOn(handler as any, 'handleCommand').mockResolvedValue(undefined);

      await (handler as any).handleMessageEvent(data);

      expect(handleCommandSpy).toHaveBeenCalledWith('ou_123', 'msg_123', '/bind ABC', undefined, undefined, undefined, true, undefined, undefined);
    });

    it('should route regular messages to handleRegularCommand', async () => {
      const data = {
        message: { message_type: 'text', content: JSON.stringify({ text: 'hello' }), message_id: 'msg_123' },
        sender: { sender_id: { open_id: 'ou_123' } }
      };

      const handleRegularCommandSpy = vi.spyOn(handler as any, 'handleRegularCommand').mockResolvedValue(undefined);

      await (handler as any).handleMessageEvent(data);

      expect(handleRegularCommandSpy).toHaveBeenCalledWith('ou_123', 'msg_123', 'hello', undefined, false, undefined, undefined, undefined, undefined, true, undefined, undefined);
    });

    it.each([
      ['reply card takes precedence over selection', 'known-card', 'selected-thread', 'reply-thread'],
      ['new message uses selection', undefined, 'selected-thread', 'selected-thread'],
      ['new message without selection falls back to CLI default', undefined, undefined, undefined],
    ])('routes the outgoing command: %s', async (_label, parentId, activeThreadId, expectedThreadId) => {
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [{ deviceId: 'dev_1', deviceName: 'Device' }] });
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'dev_1', deviceName: 'Device' });
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockConnectionHub.sendToDevice.mockResolvedValue(true);
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'reply-card' } });
      handler.setOnResolveThread(async cardId => cardId === 'known-card'
        ? { threadId: 'reply-thread', deviceId: 'dev_1' } : undefined);
      handler.setOnResolveActiveThread(async () => activeThreadId
        ? { threadId: activeThreadId, threadName: 'Selected' } : undefined);
      const onStartStreaming = vi.fn();
      handler.setOnStartStreaming(onStartStreaming);

      await (handler as any).handleMessageEvent({
        message: {
          message_type: 'text', content: JSON.stringify({ text: 'Continue this task' }),
          message_id: 'incoming-message', parent_id: parentId,
        },
        sender: { sender_id: { open_id: 'ou_123' } },
      });

      expect(mockConnectionHub.sendToDevice).toHaveBeenCalledTimes(1);
      expect(mockConnectionHub.sendToDevice).toHaveBeenCalledWith('dev_1', expect.objectContaining({
        type: 'command', openId: 'ou_123', content: 'Continue this task', threadId: expectedThreadId,
      }));
      const command = mockConnectionHub.sendToDevice.mock.calls[0][1];
      expect(onStartStreaming).toHaveBeenCalledWith(command.messageId, 'ou_123', 'reply-card', 'dev_1', expectedThreadId, false,
        undefined, !parentId && activeThreadId ? 'Selected' : undefined, undefined);
    });

    it('rejects an unknown parent card without sending to the selected or default thread', async () => {
      handler.setOnResolveThread(async () => undefined);
      const reply = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
      await (handler as any).handleMessageEvent({
        message: { message_type: 'text', content: JSON.stringify({ text: 'Do not reroute' }), message_id: 'incoming-message', parent_id: 'expired-card' },
        sender: { sender_id: { open_id: 'ou_123' } },
      });
      expect(mockConnectionHub.sendToDevice).not.toHaveBeenCalled();
      expect(reply).toHaveBeenCalledWith('incoming-message', expect.stringContaining('expired'));
    });

    it('should handle errors in handleMessageEvent', async () => {
      const data = {
        message: { message_type: 'text', content: JSON.stringify({ text: 'fail' }), message_id: 'msg_1' },
        sender: { sender_id: { open_id: 'ou_123' } }
      };
      const errorSpy = vi.spyOn(console, 'error');
      vi.spyOn(handler as any, 'parseMessageContent').mockImplementation(() => { throw new Error('Parse error'); });

      await (handler as any).handleMessageEvent(data);

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Error in handleMessageEvent'), expect.any(Error));
    });
  });

  describe('handleCommand', () => {
    it('should route /bind command correctly', async () => {
      const spy = vi.spyOn(handler as any, 'handleBindCommand').mockResolvedValue(undefined);
      await (handler as any).handleCommand('ou_123', 'msg_1', '/bind CODE');
      expect(spy).toHaveBeenCalledWith('ou_123', 'msg_1', 'CODE');
    });

    it('should show error for /bind without code', async () => {
      const spy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
      await (handler as any).handleCommand('ou_123', 'msg_1', '/bind');
      expect(spy).toHaveBeenCalledWith('msg_1', expect.stringContaining('Please provide binding code'));
    });

    it('should pass /status to the active CLI backend', async () => {
      const spy = vi.spyOn(handler as any, 'handleSlashCommandPassthrough').mockResolvedValue(undefined);
      await (handler as any).handleCommand('ou_123', 'msg_1', '/status', 'thread-2', 'Thread 2');
      expect(spy).toHaveBeenCalledWith('ou_123', 'msg_1', '/status', '/status', 'thread-2', 'Thread 2', undefined, false);
    });

    it.each(['/unbind 2', '/unbind all', '/UNBIND ALL', '/unbind 2 1', '/unbindall', '/UNBINDALL 2',
      '/unbind\nall', '/device unbind all', '/device unbind 1 2', '/device unbind 2oops', '/device unbind -1',
      '/device unbind 0', '/device unbind 3', '/device unbind 1.5'])('rejects %s locally without unbinding', async command => {
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [{ deviceId: 'first' }, { deviceId: 'second' }] });
      const pass = vi.spyOn(handler as any, 'handleSlashCommandPassthrough').mockResolvedValue(undefined);
      const reply = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
      handler.onRevokeDevice = vi.fn();
      await (handler as any).handleCommand('owner', 'msg', command);
      expect(reply).toHaveBeenCalledWith('msg', expect.stringContaining('/unbind'));
      expect(mockClient.im.message.create).not.toHaveBeenCalled();
      expect(mockBindingManager.unbindDevice).not.toHaveBeenCalled();
      expect(handler.onRevokeDevice).not.toHaveBeenCalled();
      expect(pass).not.toHaveBeenCalled();
    });

    it('should route /device command', async () => {
      const spy = vi.spyOn(handler as any, 'handleDeviceCommand').mockResolvedValue(undefined);
      await (handler as any).handleCommand('ou_123', 'msg_1', '/device list');
      expect(spy).toHaveBeenCalledWith('ou_123', 'msg_1', ['list'], '/device list');
    });

    it('should route /help command', async () => {
      const spy = vi.spyOn(handler as any, 'handleHelpCommand').mockResolvedValue(undefined);
      await (handler as any).handleCommand('ou_123', 'msg_1', '/help');
      expect(spy).toHaveBeenCalledWith('ou_123', 'msg_1');
    });

    it('forwards delegation controls to the selected device and thread', async () => {
      const spy = vi.spyOn(handler as any, 'handleSlashCommandPassthrough').mockResolvedValue(undefined);
      await (handler as any).handleCommand('ou_123', 'msg_1', '/delegation on', 'thread-2');
      expect(spy).toHaveBeenCalledWith('ou_123', 'msg_1', '/delegation on', '/delegation', 'thread-2', undefined, undefined, false);
    });

    it('should passthrough unknown slash commands', async () => {
      const spy = vi.spyOn(handler as any, 'handleSlashCommandPassthrough').mockResolvedValue(undefined);
      await (handler as any).handleCommand('ou_123', 'msg_1', '/unknown arg1');
      expect(spy).toHaveBeenCalledWith('ou_123', 'msg_1', '/unknown arg1', '/unknown', undefined, undefined, undefined, false);
    });

    it.each([
      ['/abort', '/abort'],
      ['/ABORT', '/abort'],
      ['/machine-learning', '/machine-learning'],
      ['/containers-status', '/containers-status'],
      ['/schedule cancel synthetic-schedule', '/schedule'],
    ])('preserves non-retired command %s', async (content, command) => {
      const pass = vi.spyOn(handler as any, 'handleSlashCommandPassthrough').mockResolvedValue(undefined);
      const reply = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleCommand('owner', 'active-command', content);

      expect(pass).toHaveBeenCalledWith('owner', 'active-command', content, command, undefined, undefined, undefined, false);
      expect(reply).not.toHaveBeenCalled();
    });
  });

  describe('handleBindCommand', () => {
    it('should successfully bind a user with valid code', async () => {
      mockBindingManager.redeemBindingCode.mockResolvedValue({ bindingCode: { deviceId: 'dev_123' }, alreadyBound: false, isFirstDevice: true });
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleBindCommand('ou_123', 'msg_1', 'VALID-CODE');

      expect(mockBindingManager.redeemBindingCode).toHaveBeenCalledWith('ou_123', 'VALID-CODE', 'Device', undefined, undefined);
      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('Binding successful'));
    });

    it('should fail with invalid code', async () => {
      mockBindingManager.redeemBindingCode.mockResolvedValue(null);
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleBindCommand('ou_123', 'msg_1', 'INVALID');

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('Binding code is invalid'));
    });

    it('should fail if device already bound', async () => {
      mockBindingManager.redeemBindingCode.mockResolvedValue({ bindingCode: { deviceId: 'dev_123' }, alreadyBound: true, isFirstDevice: false });
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleBindCommand('ou_123', 'msg_1', 'CODE');

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('already bound'));
    });

    it('should handle errors', async () => {
      mockBindingManager.redeemBindingCode.mockRejectedValue(new Error('DB Error'));
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleBindCommand('ou_123', 'msg_1', 'CODE');

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('Binding failed'));
    });
  });

  describe('single-device unbinding', () => {
    const devices = [{ deviceId: '2-original', deviceName: 'Laptop' }, { deviceId: 'second', deviceName: 'Studio' }];
    const control = (call: any, label: string) => JSON.parse(call[0].data.content).body.elements
      .find((element: any) => element.text?.content === label).behaviors[0].value;
    const click = (value: unknown, openId = 'owner', cardId = 'card') => handler.handleCardAction({
      operator: { open_id: openId }, context: { open_message_id: cardId }, action: { value },
    });
    beforeEach(() => {
      mockBindingManager.getUserBinding.mockResolvedValue({ devices });
      mockBindingManager.unbindDevice.mockResolvedValue(true);
      mockClient.im.message.create.mockResolvedValue({ code: 0, data: { message_id: 'card' } });
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
    });

    it.each(['/unbind 2', '/UnbindAll', '/unbind all'])('rejects a quoted rich-text %s locally', async value => {
      handler.setOnResolveThread(async () => ({ deviceId: 'second', threadId: 'thread-a' }));
      const pass = vi.spyOn(handler as any, 'handleSlashCommandPassthrough');
      await (handler as any).handleMessageEvent({ sender: { sender_id: { open_id: 'owner' } },
        message: { message_id: 'post', parent_id: 'parent', message_type: 'post',
          content: JSON.stringify({ content: [[{ tag: 'text', text: value }]] }) } });
      expect((handler as any).replyToMessage).toHaveBeenCalledWith('post', expect.stringContaining('No devices were unbound'));
      expect(pass).not.toHaveBeenCalled();
      expect(mockBindingManager.unbindDevice).not.toHaveBeenCalled();
    });

    it.each(['/unbind', '/device unbind'])('offers a picker and can be cancelled without effects for %s', async command => {
      await (handler as any).handleCommand('owner', 'msg', command);
      const card = mockClient.im.message.create.mock.calls[0];
      expect(card[0].data.content).toContain('Choose a device');
      expect(card[0].data.content).not.toContain('confirm_unbind');
      await click(control(card, 'Cancel'));
      expect(mockBindingManager.unbindDevice).not.toHaveBeenCalled();
    });

    it.each([['2-original', 'Laptop', '2-original'], ['2', 'Studio', 'second'], ['second', 'Studio', 'second']])(
      'reviews %s and requires the exact card, owner and original binding before removal', async (arg, label, id) => {
        await (handler as any).handleCommand('owner', 'msg', '/device unbind ' + arg);
        const card = mockClient.im.message.create.mock.calls[0];
        expect(card[0].data.content).toContain('Unbind ' + label);
        expect(card[0].data.content).toContain('Scheduled tasks on this device will stop');
        const confirm = control(card, 'Unbind this device');
        expect(await click(confirm, 'foreign')).toMatchObject({ toast: { type: 'error' } });
        expect(await click(confirm, 'owner', 'foreign')).toMatchObject({ toast: { type: 'error' } });
        expect(mockBindingManager.unbindDevice).not.toHaveBeenCalled();
        mockBindingManager.getUserBinding.mockResolvedValue({ devices: [...devices].reverse() });
        await click(confirm);
        expect(mockBindingManager.unbindDevice).toHaveBeenCalledWith('owner', id, expect.any(Function), 'binding');
        expect((handler as any).replyToMessage).toHaveBeenCalledWith('card', expect.stringContaining('has been unbound'));
        await click(confirm);
        expect(mockBindingManager.unbindDevice).toHaveBeenCalledOnce();
      });

    it('does not guess between an exact numeric ID and an index', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [{ ...devices[0], deviceId: '2' }, devices[1]] });
      await (handler as any).handleCommand('owner', 'msg', '/device unbind 2');
      expect((handler as any).replyToMessage).toHaveBeenCalledWith('msg', expect.stringContaining('choose by name'));
      expect(mockClient.im.message.create).not.toHaveBeenCalled();
      expect(mockBindingManager.unbindDevice).not.toHaveBeenCalled();
    });

    it('does not fall back to unbinding on an unavailable or empty picker', async () => {
      mockBindingManager.getUserBinding.mockResolvedValueOnce(null).mockResolvedValueOnce({ devices: [] });
      for (const message of ['unbound', 'empty']) await (handler as any).handleCommand('owner', message, '/unbind');
      expect(mockClient.im.message.create).not.toHaveBeenCalled();
      mockClient.im.message.create.mockRejectedValueOnce(new Error('delivery error'));
      await (handler as any).handleCommand('owner', 'msg', '/device unbind 1');
      expect((handler as any).replyToMessage).toHaveBeenCalledWith('msg', expect.stringContaining('No devices were unbound'));
      expect(mockBindingManager.unbindDevice).not.toHaveBeenCalled();
    });

    it('rejects a changed target at the serialized ownership check', async () => {
      mockBindingManager.unbindDevice.mockResolvedValue(false);
      handler.onAfterUnbind = vi.fn();
      await (handler as any).handleCommand('owner', 'msg', '/device unbind 1');
      const confirm = control(mockClient.im.message.create.mock.calls[0], 'Unbind this device');
      expect(await click(confirm)).toMatchObject({ toast: { type: 'error', content: expect.stringContaining('binding changed') } });
      expect(handler.onAfterUnbind).not.toHaveBeenCalled();
      expect((handler as any).replyToMessage).not.toHaveBeenCalled();
    });

    it('fails closed when an old device name was loaded before its new binding', async () => {
      mockBindingManager.getUserBinding.mockResolvedValueOnce({ devices: [{ ...devices[1], boundAt: 1 }] })
        .mockResolvedValueOnce({ devices: [{ ...devices[1], boundAt: 2 }] });
      await (handler as any).handleCommand('owner', 'msg', '/device unbind 1');
      const confirm = control(mockClient.im.message.create.mock.calls[0], 'Unbind this device');
      expect(await click(confirm)).toMatchObject({ toast: { type: 'error', content: expect.stringContaining('binding changed') } });
      expect(mockBindingManager.unbindDevice).not.toHaveBeenCalled();
    });

    it('reports an uncertain removal without forwarding storage errors or replaying it', async () => {
      mockBindingManager.unbindDevice.mockRejectedValueOnce(new Error('synthetic internal details'));
      await (handler as any).handleCommand('owner', 'msg', '/device unbind 1');
      const confirm = control(mockClient.im.message.create.mock.calls[0], 'Unbind this device');
      expect(await click(confirm)).toEqual({ toast: { type: 'error',
        content: 'Could not confirm device removal. Check /device before retrying.' } });
      await click(confirm);
      expect(mockBindingManager.unbindDevice).toHaveBeenCalledOnce();
    });
  });

  describe('handleDeviceCommand', () => {
    it.each([{ args: [] }, { args: ['list'] }])('opens a Card 2.0 device picker without requiring the active device online (%j)', async ({ args }) => {
      mockBindingManager.getUserBinding.mockResolvedValue({ activeDeviceId: 'd1', devices: [
        { deviceId: 'd1', deviceName: 'Laptop', boundAt: 1 }, { deviceId: 'd2', deviceName: 'Workstation', boundAt: 2 },
      ] });
      mockConnectionHub.getOnlineConnection.mockImplementation(id => id === 'd2' ? {} : undefined);
      mockClient.im.message.create.mockResolvedValue({ code: 0, data: { message_id: 'device-picker' } });
      const fallback = vi.spyOn(handler as any, 'handleDeviceList');
      await (handler as any).handleDeviceCommand('owner', 'event', args);
      const card = JSON.parse(mockClient.im.message.create.mock.calls[0][0].data.content);
      expect(card).toMatchObject({ schema: '2.0', header: { template: 'blue', title: { content: '📱 Device settings' } } });
      expect(JSON.stringify(card)).not.toContain('Switch'); expect(JSON.stringify(card)).toContain('Offline');
      expect(JSON.stringify(card)).toContain('thread_manager_open');
      expect(fallback).not.toHaveBeenCalled(); expect(mockConnectionHub.sendToDevice).not.toHaveBeenCalled();
    });

    it.each([undefined, { code: 1 }, { code: 0 }, { data: { message_id: 'unknown' } }])('falls back to the legacy list on an unconfirmed card receipt (%j)', async receipt => {
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [{ deviceId: 'd1', deviceName: 'Laptop', boundAt: 1 }] });
      mockClient.im.message.create.mockResolvedValue(receipt);
      const reply = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
      await (handler as any).handleDeviceCommand('owner', 'event', []);
      expect(reply).toHaveBeenCalledWith('event', expect.stringContaining('Use /thread to select a device and thread'));
    });

    it('should handle list subcommand', async () => {
      const binding = { devices: [{ deviceId: 'd1', deviceName: 'D1' }] };
      mockBindingManager.getUserBinding.mockResolvedValue(binding);
      const listSpy = vi.spyOn(handler as any, 'handleDeviceList').mockResolvedValue(undefined);

      await (handler as any).handleDeviceCommand('ou_123', 'msg_1', ['list']);

      expect(listSpy).toHaveBeenCalledWith('ou_123', 'msg_1', binding);
    });

    it('should show error if not bound', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue(null);
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleDeviceCommand('ou_123', 'msg_1', []);

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('not bound a device'));
    });

    it('should show error for switch without args', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [] });
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleDeviceCommand('ou_123', 'msg_1', ['switch']);

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('Please provide device ID or index'));
    });

    it('should handle errors', async () => {
      mockBindingManager.getUserBinding.mockRejectedValue(new Error('DB Error'));
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleDeviceCommand('ou_123', 'msg_1', []);

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('Error processing device command'));
    });
  });

  describe('handleDeviceList', () => {
    it('should list devices with online status', async () => {
      const binding = {
        devices: [
          { deviceId: 'd1', deviceName: 'D1', isActive: true, boundAt: Date.now() }
        ]
      };
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleDeviceList('ou_123', 'msg_1', binding);

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('🟢 Online'));
      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('⭐ ACTIVE'));
    });

    it('should show message if no devices found', async () => {
      const binding = { devices: [] };
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleDeviceList('ou_123', 'msg_1', binding);

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('No devices found'));
    });
  });

  describe('handleDeviceSwitch', () => {
    it('keeps punctuation in device labels unescaped in plain-text replies', async () => {
      const binding = { devices: [{ deviceId: 'd1', deviceName: 'my-box.local' }] };
      mockBindingManager.getUserBinding.mockResolvedValue(binding);
      mockBindingManager.switchActiveDevice.mockResolvedValue(true);
      mockBindingManager.getActiveDevice.mockResolvedValue(binding.devices[0]);
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
      await (handler as any).handleDeviceSwitch('owner', 'message', 'd1');
      expect(replySpy).toHaveBeenCalledWith('message', expect.stringContaining('my-box.local'));
      expect(replySpy.mock.calls.at(-1)![1]).not.toContain('my\\-box');
    });

    it('should switch active device by ID', async () => {
      const binding = { devices: [{ deviceId: 'd1', deviceName: 'D1' }] };
      mockBindingManager.getUserBinding.mockResolvedValue(binding);
      mockBindingManager.switchActiveDevice.mockResolvedValue(true);
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'd1', deviceName: 'D1' });
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleDeviceSwitch('ou_123', 'msg_1', 'd1');

      expect(mockBindingManager.switchActiveDevice).toHaveBeenCalledWith('ou_123', 'd1');
      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('Switched to device: **D1**'));
    });

    it('should invoke onDeviceSwitch callback with openId and old deviceId after successful switch', async () => {
      const binding = { activeDeviceId: 'old-device', devices: [{ deviceId: 'new-device', deviceName: 'New' }] };
      mockBindingManager.getUserBinding.mockResolvedValue(binding);
      mockBindingManager.switchActiveDevice.mockResolvedValue(true);
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'new-device', deviceName: 'New' });
      vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      const onDeviceSwitch = vi.fn();
      handler.onDeviceSwitch = onDeviceSwitch;

      await (handler as any).handleDeviceSwitch('ou_123', 'msg_1', 'new-device');

      expect(onDeviceSwitch).toHaveBeenCalledWith('ou_123', 'old-device', 'new-device');
    });

    it('should not invoke onDeviceSwitch callback when switch fails', async () => {
      const binding = { activeDeviceId: 'old-device', devices: [{ deviceId: 'd1', deviceName: 'D1' }] };
      mockBindingManager.getUserBinding.mockResolvedValue(binding);
      mockBindingManager.switchActiveDevice.mockResolvedValue(false);
      vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      const onDeviceSwitch = vi.fn();
      handler.onDeviceSwitch = onDeviceSwitch;

      await (handler as any).handleDeviceSwitch('ou_123', 'msg_1', 'd1');

      expect(onDeviceSwitch).not.toHaveBeenCalled();
    });

    it('should handle identifier not found', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [] });
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleDeviceSwitch('ou_123', 'msg_1', 'invalid');

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('not found'));
    });

    it('should handle switch failure', async () => {
      const binding = { devices: [{ deviceId: 'd1', deviceName: 'D1' }] };
      mockBindingManager.getUserBinding.mockResolvedValue(binding);
      mockBindingManager.switchActiveDevice.mockResolvedValue(false);
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleDeviceSwitch('ou_123', 'msg_1', 'd1');

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('Device switch failed'));
    });

    it('should handle errors', async () => {
      mockBindingManager.getUserBinding.mockRejectedValue(new Error('DB Error'));
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleDeviceSwitch('ou_123', 'msg_1', 'd1');

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('Failed to switch device'));
    });
  });

  describe('handleHelpCommand', () => {
    it('acknowledges a slow command before the callback deadline and reports a late failure', async () => {
      vi.useFakeTimers();
      try {
        let fail!: (error: Error) => void;
        vi.spyOn(handler as any, 'clickCommandMenu').mockImplementation(() => new Promise((_ok, reject) => { fail = reject; }));
        const notify = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
        const click = handler.handleCardAction({ operator: { open_id: 'owner' }, context: { open_message_id: 'menu' },
          action: { value: { action: 'command_menu' } } });
        await vi.advanceTimersByTimeAsync(1200);
        expect(await click).toMatchObject({ toast: { content: 'Processing your selection.' } });
        fail(new Error('Selection changed.'));
        await vi.advanceTimersByTimeAsync(0);
        expect(notify).toHaveBeenCalledWith('menu', 'Selection changed.');
      } finally { vi.useRealTimers(); }
    });

    it('keeps the displayed page when a menu event is delivered twice', async () => {
      mockClient.im.message.create.mockResolvedValue({ code: 0, data: { message_id: 'existing-menu' } });
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      const open = () => (handler as any).openCommandMenu('owner', undefined, undefined, undefined, undefined, true, 'event-1');
      await open();
      const chooseGroup = { operator: { open_id: 'owner' }, context: { open_message_id: 'existing-menu' },
        action: { value: { action: 'command_menu', rev: 0, op: 'group', value: 'Devices' } } };
      expect(await handler.handleCardAction(chooseGroup)).toMatchObject({ toast: { type: 'info' } });
      await open();
      expect(mockClient.im.message.create.mock.calls[0][0].data.uuid).toBe(mockClient.im.message.create.mock.calls[1][0].data.uuid);
      expect(await handler.handleCardAction(chooseGroup)).toMatchObject({ toast: { type: 'info', content: expect.stringContaining('refreshed') } });
    });

    it('opens /skills for the captured thread and routes a shortcut only for its original owner and card', async () => {
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'desktop', deviceName: 'Desktop' });
      handler.setOnResolveActiveThread(async () => ({ threadId: 'project', threadName: 'Project' }));
      const fence = { openId: 'owner', deviceId: 'desktop', revision: 1, epoch: 'binding' };
      handler.setOnCaptureSelection(() => fence);
      handler.setOnValidateSelection(() => true);
      mockClient.im.message.create.mockResolvedValue({ code: 0, data: { message_id: 'menu' } });
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      const pass = vi.spyOn(handler as any, 'handleSlashCommandPassthrough').mockResolvedValue(undefined);
      await (handler as any).handleCommand('owner', 'incoming', '/skills', undefined, undefined, undefined, true);
      const trigger = (user: string, card: string, rev = 0) => handler.handleCardAction({
        operator: { open_id: user }, context: { open_message_id: card },
        action: { value: { action: 'command_menu', op: 'choose', value: '/model', rev } },
      });
      expect(await trigger('other', 'menu')).toMatchObject({ toast: { type: 'error' } });
      expect(await trigger('owner', 'copy')).toMatchObject({ toast: { type: 'error' } });
      expect(await trigger('owner', 'menu')).toMatchObject({ toast: { type: 'info' } });
      expect(pass).toHaveBeenCalledWith('owner', 'menu', '/model', '/model', 'project', 'Project', 'desktop', false, fence, true, undefined, expect.any(Function), false, 'selected');
      handler.setOnValidateSelection(() => false);
      expect(await trigger('owner', 'menu', 1)).toMatchObject({ toast: { type: 'error' } });
      expect(pass).toHaveBeenCalledTimes(1);
      await (handler as any).handleCommand('owner', 'incoming', '/skills list');
      expect(pass).toHaveBeenLastCalledWith('owner', 'incoming', '/skills', '/skills', undefined, undefined, undefined, false);
    });

    it.each([true, false])('opens unified Threads from the Devices menu without changing scoped routing (topLevel=%s)', async topLevel => {
      const devices = [{ deviceId: 'desktop', deviceName: 'Desktop' }];
      mockBindingManager.getUserDevices.mockResolvedValue(devices);
      mockBindingManager.getActiveDevice.mockResolvedValue(devices[0]);
      mockBindingManager.getCardThreadEpoch.mockReturnValue('binding');
      const fence = { openId: 'owner', deviceId: 'desktop', revision: 1, epoch: 'binding' };
      handler.setOnCaptureSelection(() => fence); handler.setOnValidateSelection(() => true);
      const open = vi.fn(async () => {}); handler.threadManager = { open } as any;
      mockClient.im.message.create.mockResolvedValue({ code: 0, data: { message_id: 'menu' } });
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      const pass = vi.spyOn(handler as any, 'handleSlashCommandPassthrough').mockResolvedValue(undefined);
      await (handler as any).openCommandMenu('owner', 'incoming', 'project', 'Project', 'desktop', topLevel);
      const click = (rev: number, op: string, value?: string, actor = 'owner') => (handler as any).clickCommandMenu(actor, 'menu', { rev, op, value });
      await click(0, 'group', 'Devices');
      await expect(click(1, 'choose', '/thread', 'foreign')).rejects.toThrow('Reopen /skills');
      await click(1, 'choose', '/thread');
      expect(open).toHaveBeenCalledWith('owner');
      expect(pass).not.toHaveBeenCalled(); expect(mockBindingManager.switchActiveDevice).not.toHaveBeenCalled();
      await click(2, 'back');
      await click(3, 'choose', '/model');
      expect(pass).toHaveBeenCalledWith('owner', 'menu', '/model', '/model', topLevel ? undefined : 'project',
        topLevel ? undefined : 'Project', 'desktop', false, fence, true, undefined, expect.any(Function), false, topLevel ? 'selected' : 'origin');
      await click(4, 'group', 'Devices');
      if (topLevel) handler.setOnValidateSelection(() => false); else mockBindingManager.getCardThreadEpoch.mockReturnValue('changed');
      await expect(click(5, 'choose', '/thread')).rejects.toThrow('Selection changed');
      expect(open).toHaveBeenCalledOnce();
    });

    it('opens unified Threads from an unbound menu without issuing a CLI command', async () => {
      mockBindingManager.getUserDevices.mockResolvedValue([]); mockBindingManager.getActiveDevice.mockResolvedValue(null);
      mockClient.im.message.create.mockResolvedValue({ code: 0, data: { message_id: 'menu' } });
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      const open = vi.fn(async () => {}); handler.threadManager = { open } as any;
      await (handler as any).openCommandMenu('owner');
      await (handler as any).clickCommandMenu('owner', 'menu', { rev: 0, op: 'group', value: 'Devices' });
      await (handler as any).clickCommandMenu('owner', 'menu', { rev: 1, op: 'choose', value: '/thread' });
      expect(open).toHaveBeenCalledWith('owner');
      expect(mockConnectionHub.sendToDevice).not.toHaveBeenCalled();
    });

    it.each([false, true])('keeps original-ID and binding-epoch checks for menu unbind (revoked=%s)', async revoked => {
      const device = { deviceId: '2-original', deviceName: 'Workshop' };
      mockBindingManager.getUserDevices.mockResolvedValue([device]);
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [device] });
      mockBindingManager.getCardThreadEpoch.mockReturnValue('original-binding');
      mockClient.im.message.create.mockResolvedValue({ code: 0, data: { message_id: 'menu' } });
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      const unbind = vi.spyOn(handler as any, 'unbindConfirmedDevice').mockResolvedValue(undefined);
      await (handler as any).openCommandMenu('owner');
      const click = (rev: number, op: string, value?: string, form?: any) => (handler as any).clickCommandMenu('owner', 'menu', { rev, op, value }, form);
      await click(0, 'group', 'Devices'); await click(1, 'choose', '/device'); await click(2, 'choose', '/device unbind');
      await click(3, 'run', undefined, { argument: '0' });
      expect(unbind).not.toHaveBeenCalled();
      const review = JSON.parse(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content);
      const confirm = review.body.elements.find((item: any) => item.text?.content === 'Unbind this device').behaviors[0].value;
      if (revoked) {
        mockBindingManager.getCardThreadEpoch.mockReturnValue('replacement-binding');
        await expect(click(confirm.rev, confirm.op, confirm.value)).rejects.toThrow('Device binding changed');
        expect(unbind).not.toHaveBeenCalled();
      } else {
        await click(confirm.rev, confirm.op, confirm.value);
        expect(unbind).toHaveBeenCalledWith('owner', 'menu', device, 'original-binding');
      }
    });

    it('should send help message', async () => {
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
      await (handler as any).handleHelpCommand('ou_123', 'msg_1');
      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('Feishu Remote Control Help'));
      const helpMessage = replySpy.mock.calls.at(-1)?.[1] as string;
      expect(helpMessage).toContain('/unbind - Choose one device');
      expect(helpMessage).not.toMatch(/Unbind all|\/unbind all/i);
      expect(helpMessage).toContain('/delegation [on|off]');
      expect(helpMessage).toContain('/goal [objective|pause|resume|clear]');
      expect(helpMessage).toContain('/schedule - Manage one-shot and cron tasks in this thread');
      expect(helpMessage).toContain('/backend <index> - Switch all threads');
      expect(helpMessage).toContain('/backend <index> @ - Switch only the current thread');
      expect(helpMessage).toContain('/backend default @ - Clear the current thread override');
    });
  });

  describe('handleRegularCommand', () => {
    it('should send message to active device', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [{ deviceId: 'dev_1', deviceName: 'D1' }] });
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'dev_1', deviceName: 'D1' });
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockConnectionHub.sendToDevice.mockResolvedValue(true);
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'card_1' } });

      const onStartStreaming = vi.fn();
      handler.setOnStartStreaming(onStartStreaming);

      await (handler as any).handleRegularCommand('ou_123', 'msg_1', 'hello', 'thread_1');

      expect(mockConnectionHub.sendToDevice).toHaveBeenCalledWith('dev_1', expect.objectContaining({
        content: 'hello',
        threadId: 'thread_1'
      }));
      expect(onStartStreaming).toHaveBeenCalled();
    });

    it('should handle unbound user', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue(null);
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleRegularCommand('ou_123', 'msg_1', 'hello');

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('not bound a device'));
    });

    it('should handle no active device', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({});
      mockBindingManager.getActiveDevice.mockResolvedValue(null);
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleRegularCommand('ou_123', 'msg_1', 'hello');

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('No active device found'));
    });

    it('should handle ConnectionHub not initialized', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [{ deviceId: 'dev_1' }] });
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'dev_1' });
      handler.setConnectionHub(null as any);
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleRegularCommand('ou_123', 'msg_1', 'hello');

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('ConnectionHub not initialized'));
    });

    it('should fail if device is offline', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [{ deviceId: 'dev_1', deviceName: 'D1' }] });
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'dev_1', deviceName: 'D1' });
      mockConnectionHub.isDeviceOnline.mockReturnValue(false);
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleRegularCommand('ou_123', 'msg_1', 'hello');

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('currently offline'));
    });

    it('should handle send failure', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [{ deviceId: 'dev_1' }] });
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'dev_1' });
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockConnectionHub.sendToDevice.mockResolvedValue(false);
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'card_1' } });
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
      
      handler.setOnStartStreaming(() => {});

      await (handler as any).handleRegularCommand('ou_123', 'msg_1', 'hello');

      expect(mockClient.im.message.patch).toHaveBeenCalledWith(expect.objectContaining({
        path: { message_id: 'card_1' }, data: { content: expect.stringContaining('Command was not sent') },
      }));
      expect(replySpy).not.toHaveBeenCalled();
    });

    it('should handle errors', async () => {
      mockBindingManager.getUserBinding.mockRejectedValue(new Error('DB Error'));
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleRegularCommand('ou_123', 'msg_1', 'hello');

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('Error processing command'));
    });
  });

  describe('handleSlashCommandPassthrough', () => {
    it.each([10, 19, 20])('checks the destination device catalog when creating with %s existing threads', async count => {
      const device = { deviceId: 'synthetic-device' };
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [device] });
      mockBindingManager.getActiveDevice.mockResolvedValue(device);
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockConnectionHub.sendToDevice.mockResolvedValue(true);
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'synthetic-card' } });
      handler.onNewThreadCatalog = vi.fn(async () => Array.from({ length: count }, (_, i) => ({
        id: `thread-${i}`, name: i ? `thread-${i}` : 'default', status: 'idle' as const,
      })));
      const reply = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);
      await (handler as any).handleSlashCommandPassthrough('synthetic-owner', 'synthetic-message', '/thread new', '/thread');
      expect(handler.onNewThreadCatalog).toHaveBeenCalledWith('synthetic-owner', device.deviceId);
      if (count === 20) {
        expect(mockConnectionHub.sendToDevice).not.toHaveBeenCalled();
        expect(reply).toHaveBeenCalledWith('synthetic-message', expect.stringContaining('thread limit'));
      } else {
        expect(mockConnectionHub.sendToDevice).toHaveBeenCalledWith(device.deviceId,
          expect.objectContaining({ content: '/thread new', isSlashCommand: true }));
      }
    });

    it.each(['default', 'selected', 'reply', 'app', 'old peer', 'replaced peer'])('forwards ordinary text with the correct recovery authority: %s', async target => {
      const device = { deviceId: 'fixture-device' };
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [device] });
      mockBindingManager.getActiveDevice.mockResolvedValue(device);
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockConnectionHub.supportsAgyHumanRecovery.mockReturnValue(target !== 'old peer');
      if (target === 'replaced peer') mockConnectionHub.supportsAgyHumanRecovery.mockReturnValueOnce(false);
      mockConnectionHub.sendToDevice.mockResolvedValue(true);
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'fixture-card' } });
      handler.setOnResolveThread(async () => ({ threadId: 'original', deviceId: device.deviceId }));
      handler.setOnResolveActiveThread(async () => target === 'selected' ? { threadId: 'selected-id', threadName: 'named' } : undefined);
      const createdAt = Date.now();
      const event = { sender: { sender_type: target === 'app' ? 'app' : 'user', sender_id: { open_id: 'owner' } },
        message: { message_type: 'text', create_time: String(createdAt), message_id: 'fixture-message',
          parent_id: target === 'reply' ? 'original-card' : undefined, content: JSON.stringify({ text: 'Continue here' }) } };
      await (handler as any).handleMessageEvent(event);
      if (target === 'replaced peer') {
        expect(mockConnectionHub.sendToDevice).not.toHaveBeenCalled();
        expect(mockBindingManager.consumeAgyConfirmation).not.toHaveBeenCalled();
        return;
      }
      expect(mockConnectionHub.sendToDevice).toHaveBeenCalledOnce();
      const frame = mockConnectionHub.sendToDevice.mock.calls[0][1];
      const threadId = target === 'reply' ? 'original' : target === 'selected' ? 'selected-id' : undefined;
      expect(frame).toMatchObject({ type: 'command', openId: 'owner', threadId, content: 'Continue here' });
      if (target === 'app' || target === 'old peer') {
        expect(frame.humanSource).toBeUndefined();
        return;
      }
      expect(frame.humanSource).toEqual({ originalMessageId: 'fixture-message', createdAt, deviceId: device.deviceId,
        threadId: threadId ?? null, bindingEpoch: 'binding', registrationId: 'authenticated-fixture' });
      mockBindingManager.consumeAgyConfirmation.mockRejectedValue(new Error('Consumed'));
      await (handler as any).handleMessageEvent(event);
      expect(mockConnectionHub.sendToDevice).toHaveBeenCalledOnce();
    });

    it('refuses a fresh skewed message when its active device changes during card creation', async () => {
      const original = { deviceId: 'fixture-device' }, replacement = { deviceId: 'replacement-device' };
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [original, replacement] });
      mockBindingManager.getActiveDevice.mockResolvedValue(original);
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockConnectionHub.supportsAgyHumanRecovery.mockReturnValue(true);
      mockClient.im.message.create.mockImplementationOnce(async () => {
        mockBindingManager.getActiveDevice.mockResolvedValue(replacement);
        return { data: { message_id: 'fixture-card' } };
      });
      const createdAt = Date.now() + 20_000;
      await (handler as any).handleRegularCommand('owner', 'fixture-message', 'Continue', undefined,
        false, undefined, undefined, undefined, undefined, true, undefined, { createdAt });
      expect(mockBindingManager.consumeAgyConfirmation).toHaveBeenCalledWith('owner', original.deviceId, 'binding', 'fixture-message', createdAt);
      expect(mockConnectionHub.sendToDevice).not.toHaveBeenCalled();
    });

    it('should passthrough unknown command to device', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [{ deviceId: 'dev_1', deviceName: 'D1' }] });
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'dev_1', deviceName: 'D1' });
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockConnectionHub.sendToDevice.mockResolvedValue(true);
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'card_1' } });

      await (handler as any).handleSlashCommandPassthrough('ou_123', 'msg_1', '/custom arg', '/custom');

      expect(mockConnectionHub.sendToDevice).toHaveBeenCalledWith('dev_1', expect.objectContaining({
        content: '/custom arg',
        isSlashCommand: true
      }));
    });

    it('should handle unbound user', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue(null);
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleSlashCommandPassthrough('ou_123', 'msg_1', '/custom', '/custom');

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('not bound a device'));
    });

    it('should handle no active device', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({});
      mockBindingManager.getActiveDevice.mockResolvedValue(null);
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleSlashCommandPassthrough('ou_123', 'msg_1', '/custom', '/custom');

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('No active device found'));
    });

    it('should handle ConnectionHub not initialized', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [{ deviceId: 'dev_1' }] });
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'dev_1' });
      handler.setConnectionHub(null as any);
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleSlashCommandPassthrough('ou_123', 'msg_1', '/custom', '/custom');

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('ConnectionHub not initialized'));
    });

    it('should fail if device is offline', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [{ deviceId: 'dev_1', deviceName: 'D1' }] });
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'dev_1', deviceName: 'D1' });
      mockConnectionHub.isDeviceOnline.mockReturnValue(false);
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleSlashCommandPassthrough('ou_123', 'msg_1', '/custom', '/custom');

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('currently offline'));
    });

    it.each([true, false])('retires an unsent slash command and falls back if its card cannot be updated (patch=%s)', async patched => {
      mockBindingManager.getUserBinding.mockResolvedValue({ devices: [{ deviceId: 'dev_1' }] });
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'dev_1' });
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockConnectionHub.sendToDevice.mockResolvedValue(false);
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'card_1' } });
      mockClient.im.message.patch.mockResolvedValue({ code: patched ? 0 : 1001 });
      handler.onCommandNotSent = vi.fn();
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleSlashCommandPassthrough('ou_123', 'msg_1', '/custom', '/custom');

      expect(handler.onCommandNotSent).toHaveBeenCalledWith(expect.any(String), 'dev_1');
      const failed = JSON.parse(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content);
      expect(JSON.parse(mockClient.im.message.create.mock.calls.at(-1)[0].data.content)).not.toHaveProperty('header');
      expect(failed.header).toMatchObject({ template: 'red', title: { content: 'Thread · Not sent' } });
      expect(failed.body.elements[0].content).toContain('Command sending failed');
      if (patched) expect(replySpy).not.toHaveBeenCalled();
      else expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('Command sending failed'));
    });

    it('should handle errors', async () => {
      mockBindingManager.getUserBinding.mockRejectedValue(new Error('DB Error'));
      const replySpy = vi.spyOn(handler as any, 'replyToMessage').mockResolvedValue(undefined);

      await (handler as any).handleSlashCommandPassthrough('ou_123', 'msg_1', '/custom', '/custom');

      expect(replySpy).toHaveBeenCalledWith('msg_1', expect.stringContaining('Error processing command'));
    });
  });

  describe('handleCardAction', () => {
    it('routes maintenance actions with the original operator and card without selecting a thread', async () => {
      const action = vi.fn().mockResolvedValue('Maintenance action accepted.');
      handler.onMaintenanceAction = action;
      handler.onCardSwitchThread = vi.fn();
      const event = { operator: { open_id: 'owner' }, context: { open_message_id: 'card-1' },
        action: { value: JSON.stringify({ action: 'maintenance_view', id: 'notice-1', offset: 10 }) } };
      expect(await handler.handleCardAction(event)).toEqual({ toast: { type: 'info', content: 'Maintenance action accepted.' } });
      expect(action).toHaveBeenLastCalledWith('owner', 'notice-1', 'card-1', 'view', 10);
      await handler.handleCardAction({ ...event, action: { value: { action: 'maintenance_reply', id: 'reminder-1', decision: 'dismiss' } } });
      expect(action).toHaveBeenLastCalledWith('owner', 'reminder-1', 'card-1', 'dismiss', undefined);
      expect(handler.onCardSwitchThread).not.toHaveBeenCalled();

      action.mockClear();
      expect(await handler.handleCardAction({ ...event, context: {} })).toMatchObject({ toast: { type: 'error' } });
      expect(action).not.toHaveBeenCalled();
      action.mockRejectedValueOnce(new Error('Maintenance card expired.'));
      expect(await handler.handleCardAction(event)).toEqual({ toast: { type: 'error', content: 'Maintenance card expired.' } });
      action.mockRejectedValueOnce('untrusted error');
      expect(await handler.handleCardAction(event)).toEqual({ toast: { type: 'error', content: 'Maintenance action failed.' } });
    });

    it('passes approval clicks with the operator and source card, including errors for expired requests', async () => {
      handler.onApprovalAction = vi.fn().mockResolvedValue('Waiting for CLI confirmation.');
      const event = { operator: { open_id: 'owner' }, context: { open_message_id: 'card-1' },
        action: { value: { action: 'approval_reply', requestId: 'request-1', decision: 'remember' } } };
      expect(await handler.handleCardAction(event)).toEqual({ toast: { type: 'info', content: 'Waiting for CLI confirmation.' } });
      expect(handler.onApprovalAction).toHaveBeenCalledWith('owner', 'request-1', 'card-1', 'remember');
      vi.mocked(handler.onApprovalAction).mockRejectedValue(new Error('Approval expired'));
      expect(await handler.handleCardAction(event)).toEqual({ toast: { type: 'error', content: 'Approval expired' } });
    });

    it('should handle switch_thread action', async () => {
      const onCardSwitchThread = vi.fn().mockResolvedValue(undefined);
      handler.onCardSwitchThread = onCardSwitchThread;
      const refreshSpy = vi.spyOn(handler as any, 'refreshThreadSwitchButtons').mockResolvedValue(undefined);

      const data = {
        operator: { open_id: 'ou_123' },
        action: { value: { action: 'switch_thread', threadId: 't1', threadName: 'T1' } },
        context: { open_message_id: 'card_1' }
      };

      const result = await handler.handleCardAction(data);

      expect(onCardSwitchThread).toHaveBeenCalledWith('ou_123', 'card_1', 't1', 'T1', undefined);
      expect(refreshSpy).toHaveBeenCalledWith('card_1', '', 't1');
      expect(result).toEqual({ toast: expect.objectContaining({ content: 'Switched to: T1' }) });
    });

    it('deduplicates in-flight switches per actor for a bounded time without retaining raw event IDs', async () => {
      const now = Date.now();
      const switchThread = vi.fn().mockResolvedValue({ notice: 'Received' });
      handler.onCardSwitchThread = switchThread;
      const event = (actor: string) => ({ event_id: 'synthetic-delivery', operator: { open_id: actor },
        context: { open_message_id: 'source' }, action: { value: { action: 'switch_thread', threadId: 'target' } } });
      const first = handler.handleCardAction(event('first'));
      expect((await handler.handleCardAction(event('first'))).toast.content).toContain('already received');
      await first;
      await handler.handleCardAction(event('second'));
      expect(switchThread).toHaveBeenCalledTimes(2);
      expect(switchThread.mock.calls[0][4]).toMatch(/^[0-9a-f]{64}$/);
      expect(switchThread.mock.calls[0][4]).not.toEqual(switchThread.mock.calls[1][4]);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 3_601_000);
      try { await handler.handleCardAction(event('first')); }
      finally { clock.mockRestore(); }
      expect(switchThread).toHaveBeenCalledTimes(3);
    });

    it('should handle switch_thread with error', async () => {
      const onCardSwitchThread = vi.fn().mockRejectedValue(new Error('Switch failed'));
      handler.onCardSwitchThread = onCardSwitchThread;

      const data = {
        operator: { open_id: 'ou_123' },
        action: { value: { action: 'switch_thread', threadId: 't1' } }
      };

      await handler.handleCardAction(data);
      // Should not throw, just log error
    });

    it('should handle new_thread action', async () => {
      const onCardNewThread = vi.fn().mockResolvedValue(undefined);
      handler.onCardNewThread = onCardNewThread;

      const data = {
        operator: { open_id: 'ou_123' },
        action: { value: { action: 'new_thread' } },
        context: { open_message_id: 'card_1' }
      };

      const result = await handler.handleCardAction(data);

      expect(onCardNewThread).toHaveBeenCalledWith('ou_123', 'card_1', undefined);
      expect(result).toEqual({ toast: expect.objectContaining({ content: 'Creating new thread...' }) });
    });

    it('acknowledges a pending selection without rendering success or updating selected buttons', async () => {
      handler.onCardSwitchThread = vi.fn().mockResolvedValue({ notice: 'The selection is still being saved.' });
      const refresh = vi.spyOn(handler as any, 'refreshThreadSwitchButtons');
      const result = await handler.handleCardAction({ operator: { open_id: 'user-a' },
        context: { open_message_id: 'card-a' }, action: { value: { action: 'switch_thread', threadId: 'target' } } });
      expect(result).toEqual({ toast: { type: 'info', content: 'The selection is still being saved.' } });
      expect(refresh).not.toHaveBeenCalled();
    });

    it('should route queue confirmation actions to the CLI callback', async () => {
      const onQueueAction = vi.fn().mockResolvedValue('sent');
      handler.onQueueAction = onQueueAction;

      const result = await handler.handleCardAction({
        operator: { open_id: 'ou_123' },
        action: { value: { action: 'queue_confirm', queueId: 'q-1', threadId: 't1' } },
        context: { open_message_id: 'card-1' },
      });

      expect(onQueueAction).toHaveBeenCalledWith('ou_123', 'confirm', 'q-1', 't1', 'card-1');
      expect(result).toEqual({ toast: expect.objectContaining({ content: 'Queue confirmation sent' }) });
    });

    it('should report repeated queue confirmation clicks as already processed', async () => {
      const onQueueAction = vi.fn()
        .mockResolvedValueOnce('sent')
        .mockResolvedValueOnce('already_processed');
      handler.onQueueAction = onQueueAction;

      const data = {
        operator: { open_id: 'ou_123' },
        action: { value: { action: 'queue_confirm', queueId: 'q-1', threadId: 't1' } },
        context: { open_message_id: 'card-1' },
      };

      const firstResult = await handler.handleCardAction(data);
      const secondResult = await handler.handleCardAction(data);

      expect(onQueueAction).toHaveBeenCalledTimes(2);
      expect(firstResult).toEqual({ toast: expect.objectContaining({ content: 'Queue confirmation sent' }) });
      expect(secondResult).toEqual({ toast: expect.objectContaining({ content: 'This queue request was already processed' }) });
    });

    it('steers once on the original device without a placeholder or queued execution', async () => {
      const route = (handler as any).store.getCardThread('card-1');
      route.canSteer = true;
      handler.onQueueAction = handler.sendQueueActionFromCardAction.bind(handler);
      const start = vi.fn();
      handler.setOnStartStreaming(start);
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'other-device' });
      mockBindingManager.getUserDevices.mockResolvedValue([{ deviceId: 'device-1' }, { deviceId: 'other-device' }]);
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockConnectionHub.sendToDevice.mockResolvedValue(true);
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      const click = {
        operator: { open_id: 'ou_123' }, context: { open_message_id: 'card-1' },
        action: { value: { action: 'queue_steer', queueId: 'q-1', threadId: 't1' } },
      };
      expect(await handler.handleCardAction(click)).toEqual({
        toast: { type: 'info', content: 'Current turn update requested' },
      });
      for (const action of ['steer', 'confirm', 'cancel'] as const) {
        await expect(handler.sendQueueActionFromCardAction('ou_123', action, 'q-1', 't1', 'card-1'))
          .resolves.toBe('already_processed');
      }
      expect(mockConnectionHub.sendToDevice).toHaveBeenCalledOnce();
      expect(mockConnectionHub.sendToDevice).toHaveBeenCalledWith('device-1', expect.objectContaining({
        type: 'command', messageId: expect.stringMatching(/^queue-steer-/),
        content: '/queue steer q-1', openId: 'ou_123', threadId: 't1',
      }));
      expect(start).not.toHaveBeenCalled();
      expect(mockClient.im.message.create).not.toHaveBeenCalled();
      const patch = mockClient.im.message.patch.mock.calls[0][0];
      expect(patch.path.message_id).toBe('card-1');
      expect(JSON.parse(patch.data.content).header).toMatchObject({ template: 'blue', title: { content: 'Sending update…' } });
      expect(patch.data.content).not.toMatch(/queue_steer|Added to|Running/);
      const { messageId } = mockConnectionHub.sendToDevice.mock.calls[0][1];
      expect(handler.isQueueResponseCurrent(messageId, 'ou_123', 'device-1', 't1')).toBe(true);
      expect(handler.isQueueResponseCurrent(messageId, 'ou_123', 'device-1')).toBe(false);
      expect(handler.isQueueResponseCurrent(messageId, 'other', 'device-1', 't1')).toBe(false);
      expect(handler.isQueueResponseCurrent(messageId, 'ou_123', 'other-device', 't1')).toBe(false);
      expect(handler.isQueueResponseCurrent(messageId, 'ou_123', 'device-1', 'other')).toBe(false);
      mockBindingManager.getCardThreadEpoch.mockReturnValue('rebound');
      expect(handler.isQueueResponseCurrent(messageId, 'ou_123', 'device-1', 't1')).toBe(false);
    });

    it('rejects forged steering eligibility and a binding changed during dispatch', async () => {
      handler.onQueueAction = handler.sendQueueActionFromCardAction.bind(handler);
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockBindingManager.getUserDevices.mockResolvedValue([{ deviceId: 'device-1' }]);
      const click = {
        operator: { open_id: 'ou_123' }, context: { open_message_id: 'card-1' },
        action: { value: { action: 'queue_steer', queueId: 'q-1', threadId: 't1', canSteer: true } },
      };
      expect(await handler.handleCardAction(click)).toMatchObject({ toast: { type: 'error' } });
      (handler as any).store.getCardThread('card-1').canSteer = true;
      mockBindingManager.getUserDevices.mockImplementationOnce(async () => {
        mockBindingManager.getCardThreadEpoch.mockReturnValue('rebound');
        return [{ deviceId: 'device-1' }];
      });
      expect(await handler.handleCardAction(click)).toMatchObject({ toast: { type: 'error' } });
      expect(mockConnectionHub.sendToDevice).not.toHaveBeenCalled();
    });

    it('should send a queue action once and update the original card', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({});
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'device-1' });
      mockBindingManager.getUserDevices.mockResolvedValue([{ deviceId: 'device-1' }]);
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockConnectionHub.sendToDevice.mockResolvedValue(true);
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'queued-card' } });
      mockClient.im.message.patch.mockResolvedValue({});

      const firstResult = await handler.sendQueueActionFromCardAction('ou_123', 'confirm', 'q-1', 't1', 'card-1');
      const secondResult = await handler.sendQueueActionFromCardAction('ou_123', 'confirm', 'q-1', 't1', 'card-1');

      expect(firstResult).toBe('sent');
      expect(secondResult).toBe('already_processed');
      expect(mockConnectionHub.sendToDevice).toHaveBeenCalledTimes(1);
      expect(mockClient.im.message.create).toHaveBeenCalledTimes(1);
      expect(mockClient.im.message.patch).toHaveBeenCalledWith({
        path: { message_id: 'card-1' },
        data: {
          content: expect.any(String),
        },
      });
      const receipt = JSON.parse(mockClient.im.message.patch.mock.calls[0][0].data.content);
      expect(JSON.stringify(receipt)).not.toContain('queue_confirm');
      expect(receipt.header).toMatchObject({ template: 'blue', title: { content: 'Adding to queue…' } });
    });

    it('defers card creation for a capable CLI until execution starts', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({});
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'device-1' });
      mockBindingManager.getUserDevices.mockResolvedValue([{ deviceId: 'device-1' }]);
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockConnectionHub.supportsQueueStarted.mockReturnValue(true);
      mockConnectionHub.sendToDevice.mockResolvedValue(true);
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      const onStart = vi.fn();
      handler.setOnStartStreaming(onStart);

      await handler.sendQueueActionFromCardAction('ou_123', 'confirm', 'q-1', 't1', 'card-1');

      expect(mockClient.im.message.create).not.toHaveBeenCalled();
      expect(onStart).toHaveBeenCalledWith(expect.any(String), 'ou_123', null, 'device-1', 't1', false, 'card-1', undefined, undefined);
      const executionId = onStart.mock.calls[0][0];
      expect(mockConnectionHub.sendToDevice).toHaveBeenCalledWith('device-1', expect.objectContaining({
        content: `/queue confirm q-1 ${executionId}`,
      }));
      await handler.markQueueCardStarted('card-1');
      const card = JSON.parse(mockClient.im.message.patch.mock.calls.at(-1)[0].data.content);
      expect(card.header.title.content).toBe('Task started');
      expect(JSON.stringify(card)).toContain('new execution card');
    });

    it('fences a queue card created across an ownership change before dispatch', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({});
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'device-1' });
      mockBindingManager.getUserDevices.mockResolvedValue([{ deviceId: 'device-1' }]);
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockConnectionHub.supportsQueueStarted.mockReturnValue(false);
      const fence = { openId: 'ou_123', deviceId: 'device-1', revision: 1, epoch: 'binding' };
      handler.setOnCaptureSelection(() => fence);
      let current = true;
      handler.setOnValidateSelection(() => current);
      let release!: (id: string) => void;
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      vi.spyOn(handler, 'sendStreamingStart').mockImplementationOnce(() => {
        entered();
        return new Promise(resolve => { release = resolve; });
      });
      const onStart = vi.fn();
      handler.setOnStartStreaming(onStart);
      const action = handler.sendQueueActionFromCardAction('ou_123', 'confirm', 'q-1', 't1', 'card-1');
      const rejected = expect(action).rejects.toThrow('device changed');
      await started;
      current = false; mockBindingManager.getCardThreadEpoch.mockReturnValue('rebound');
      release('late-card');
      await rejected;
      expect(onStart).toHaveBeenCalledWith(expect.any(String), 'ou_123', 'late-card', 'device-1', 't1', false,
        'card-1', undefined, fence);
      expect(mockConnectionHub.sendToDevice).not.toHaveBeenCalled();
    });

    it('keeps a fast start from being overwritten by the confirmation receipt', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({});
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'device-1' });
      mockBindingManager.getUserDevices.mockResolvedValue([{ deviceId: 'device-1' }]);
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockConnectionHub.supportsQueueStarted.mockReturnValue(true);
      mockClient.im.message.patch.mockResolvedValue({ code: 0 });
      let sent!: (success: boolean) => void;
      mockConnectionHub.sendToDevice.mockReturnValue(new Promise(resolve => { sent = resolve; }));
      const confirmation = handler.sendQueueActionFromCardAction('ou_123', 'confirm', 'q-1', 't1', 'card-1');
      await vi.waitFor(() => expect(mockConnectionHub.sendToDevice).toHaveBeenCalled());
      const started = handler.markQueueCardStarted('card-1');
      await Promise.resolve();
      expect(mockClient.im.message.patch).not.toHaveBeenCalled();
      sent(true);
      await Promise.all([confirmation, started]);
      expect(mockClient.im.message.patch.mock.calls[0][0].data.content).toContain('Adding to queue');
      expect(mockClient.im.message.patch.mock.calls[1][0].data.content).toContain('Task started');
    });

    it('allows queue confirmation retry after durable card registration fails', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({});
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'device-1' });
      mockBindingManager.getUserDevices.mockResolvedValue([{ deviceId: 'device-1' }]);
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockConnectionHub.sendToDevice.mockResolvedValue(true);
      mockClient.im.message.create.mockResolvedValue({ data: { message_id: 'queued-card' } });
      mockClient.im.message.patch.mockResolvedValue({});
      const onStart = vi.fn().mockRejectedValueOnce(new Error('Synthetic persistence failure')).mockResolvedValue(undefined);
      handler.setOnStartStreaming(onStart);
      await expect(handler.sendQueueActionFromCardAction('ou_123', 'confirm', 'q-1', 't1', 'card-1'))
        .rejects.toThrow('Synthetic persistence failure');
      expect(mockConnectionHub.sendToDevice).not.toHaveBeenCalled();
      expect(mockClient.im.message.patch).not.toHaveBeenCalled();
      await expect(handler.sendQueueActionFromCardAction('ou_123', 'confirm', 'q-1', 't1', 'card-1')).resolves.toBe('sent');
      expect(onStart).toHaveBeenCalledTimes(2);
      expect(mockConnectionHub.sendToDevice).toHaveBeenCalledTimes(1);
    });

    it('preserves confirmation buttons and allows retry after a send failure', async () => {
      mockBindingManager.getUserBinding.mockResolvedValue({});
      mockBindingManager.getActiveDevice.mockResolvedValue({ deviceId: 'device-1' });
      mockBindingManager.getUserDevices.mockResolvedValue([{ deviceId: 'device-1' }]);
      mockConnectionHub.isDeviceOnline.mockReturnValue(true);
      mockConnectionHub.supportsQueueStarted.mockReturnValue(true);
      mockConnectionHub.sendToDevice.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      mockClient.im.message.patch.mockResolvedValue({});
      await expect(handler.sendQueueActionFromCardAction('ou_123', 'confirm', 'q-1', 't1', 'card-1')).rejects.toThrow('Failed to send');
      expect(mockClient.im.message.patch).not.toHaveBeenCalled();
      await expect(handler.sendQueueActionFromCardAction('ou_123', 'confirm', 'q-1', 't1', 'card-1')).resolves.toBe('sent');
    });

    it('should handle new_thread with error', async () => {
      const onCardNewThread = vi.fn().mockRejectedValue(new Error('New failed'));
      handler.onCardNewThread = onCardNewThread;

      const data = {
        operator: { open_id: 'ou_123' },
        action: { value: { action: 'new_thread' } }
      };

      await handler.handleCardAction(data);
    });

    it('should handle malformed action value', async () => {
      const data = {
        operator: { open_id: 'ou_123' },
        action: { value: '{invalid json}' }
      };

      const result = await handler.handleCardAction(data);
      expect(result).toBeUndefined();
    });

    it('should return if missing openId or actionValue', async () => {
      expect(await handler.handleCardAction({})).toBeUndefined();
    });
  });

  describe('refreshThreadSwitchButtons', () => {
    it('reports an unavailable card without patching or logging the card identifier', async () => {
      await expect(handler.refreshThreadSwitchButtons('invalid_card', 't1')).resolves.toBe(false);
      expect(mockClient.im.message.patch).not.toHaveBeenCalled();
      expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('invalid_card'));
    });

    it('should patch card with updated elements', async () => {
      // Setup state
      (handler as any).threadSwitchCardState.set('card_1', {
        baseElements: [{ tag: 'markdown', content: 'Base' }],
        threads: [{ id: 't1', name: 'T1' }],
        activeThreadId: 't0',
        createdAt: Date.now()
      });

      mockClient.im.message.patch.mockResolvedValueOnce({}).mockResolvedValueOnce({ code: 0 });
      await expect(handler.refreshThreadSwitchButtons('card_1', 't1')).resolves.toBe(false);
      expect((handler as any).threadSwitchCardState.get('card_1').activeThreadId).toBe('t0');
      await expect(handler.refreshThreadSwitchButtons('card_1', 't1')).resolves.toBe(true);

      expect(mockClient.im.message.patch).toHaveBeenCalledWith(expect.objectContaining({
        path: { message_id: 'card_1' }
      }));
    });
  });

  describe('replyToMessage', () => {
    it('should call client.im.message.reply', async () => {
      await (handler as any).replyToMessage('msg_1', 'hello');
      expect(mockClient.im.message.reply).toHaveBeenCalledWith({
        path: { message_id: 'msg_1' },
        data: {
          msg_type: 'text',
          content: JSON.stringify({ text: 'hello' })
        }
      });
    });
  });

  describe('start and stop', () => {
    it('should start websocket client', async () => {
      const startSpy = vi.fn().mockResolvedValue(undefined);
      const mockWSClient = { start: startSpy };
      (lark.WSClient as any).mockImplementation(() => mockWSClient);

      await handler.start();

      expect(startSpy).toHaveBeenCalled();
    });

    it('should stop websocket client', async () => {
      const closeSpy = vi.fn();
      const mockWSClient = { start: vi.fn(), close: closeSpy };
      (lark.WSClient as any).mockImplementation(() => mockWSClient);

      await handler.start();
      await handler.stop();

      expect(closeSpy).toHaveBeenCalledWith({ force: true });
      expect(mockBindingManager.close).toHaveBeenCalled();
    });

    it('should handle stop without started client', async () => {
      await handler.stop();
      expect(mockBindingManager.close).toHaveBeenCalled();
    });

    it('should handle errors in stop', async () => {
      mockBindingManager.close.mockRejectedValue(new Error('Close error'));
      await expect(handler.stop()).rejects.toThrow('Close error');
    });

    it('should handle close errors', async () => {
      const closeSpy = vi.fn().mockImplementation(() => { throw new Error('Close fail'); });
      const mockWSClient = { start: vi.fn(), close: closeSpy };
      (lark.WSClient as any).mockImplementation(() => mockWSClient);

      await handler.start();
      await handler.stop(); // Should not throw because it catches SDK close errors
      expect(closeSpy).toHaveBeenCalled();
    });

    it('should cleanup timer on stop', async () => {
      await handler.start();
      expect((handler as any).threadSwitchStateCleanupTimer).toBeDefined();
      await handler.stop();
      expect((handler as any).threadSwitchStateCleanupTimer).toBeNull();
    });
  });

  describe('settings card actions', () => {
    const backendMenu = () => ({
      snapshotId: 'snap-1', kind: 'backend', threadId: 'thread-1', threadName: 'default',
      coordinatorBackend: 'claude', targetBackend: 'claude',
      backends: [
        { value: 'claude', label: 'Claude Code', installed: true },
        { value: 'codex', label: 'Codex CLI', installed: true },
      ],
      choices: [], effectiveSource: 'configured', supportsReset: false,
      busy: false, expiresAt: Date.now() + 60_000,
    } as const);

    function findButton(elements: any[], op: string): any {
      let found: any;
      const visit = (node: any) => {
        if (!node || typeof node !== 'object') return;
        if (node.tag === 'button' && node.behaviors?.[0]?.value?.op === op && !node.disabled) found = node;
        for (const child of Object.values(node)) {
          if (Array.isArray(child)) child.forEach(visit);
          else if (child && typeof child === 'object') visit(child);
        }
      };
      elements.forEach(visit);
      return found;
    }

    it('finalizes a bare settings card, binds the delivered card and routes a backend click to the CLI', async () => {
      const { SettingsCards } = await import('../src/feishu/SettingsCards');
      const delivered = new Map<string, string>();
      mockClient.im.message.patch.mockImplementation(async (request: any) => {
        delivered.set(request.path.message_id, request.data.content); return {};
      });
      mockClient.im.message.create.mockImplementation(async (request: any) => {
        const id = 'settings-card'; delivered.set(id, request.data.content); return { data: { message_id: id } };
      });
      const send = vi.fn(async () => true);
      const cards = new SettingsCards({
        ownsDevice: async () => true,
        available: () => true,
        send,
        update: (cardId, elements, header) => handler.updateApprovalCard(cardId, elements, header),
      });
      handler.settingsCards = cards;
      try {
        const prepared = cards.present({ openId: 'owner', deviceId: 'device', menu: backendMenu(), requestMessageId: 'req-1' })!;
        const deliveredIds: string[] = [];
        const ok = await handler.finalizeStreamingMessage('root', prepared.elements, undefined, 'owner', '/workspace/project', 'thread-1',
          [{ id: 'thread-1', name: 'default', status: 'idle' }], 'thread-1', undefined, undefined, true,
          { bare: true, onDelivered: ids => { deliveredIds.push(...ids); prepared.deliver(ids); } });
        expect(ok).toBe(true);
        // The placeholder card itself becomes the settings card (no duplicate).
        expect(deliveredIds).toEqual(['root']);
        const card = JSON.parse(delivered.get('root')!);
        const cardText = JSON.stringify(card);
        expect(cardText).toContain('"action":"settings"');
        // Bare finalize: no streaming header, completion footer or thread-switch rows.
        expect(cardText).not.toContain('Completed');
        expect(cardText).not.toContain('🧵');
        expect(cardText).not.toContain('switch_thread');

        const choice = findButton(card.body.elements, 'apply');
        expect(choice.text.content).toBe('Codex CLI');
        expect(cardText).not.toContain('Confirm');
        const result = await handler.handleCardAction({ operator: { open_id: 'owner' },
          context: { open_message_id: 'root' }, action: { value: choice.behaviors[0].value } });
        expect(result?.toast.type).toBe('info');
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0][0]).toBe('device');
        const action = send.mock.calls[0][1];
        expect(action).toMatchObject({ type: 'settings_action', operation: 'apply', value: 'codex',
          scope: 'thread', threadId: 'thread-1', snapshotId: 'snap-1', openId: 'owner' });

        await cards.resolve('device', { type: 'settings_result', messageId: action.messageId, openId: 'owner',
          threadId: 'thread-1', snapshotId: 'snap-1', success: true, notice: 'Backend applied.', timestamp: Date.now() });
        await vi.waitFor(() => expect(delivered.get('root')).toContain('Backend applied.'));
        // Terminal state carries no live controls.
        expect(findButton(JSON.parse(delivered.get('root')!).body.elements, 'apply')).toBeUndefined();
      } finally {
        cards.destroy();
      }
    });

    it('keeps expanded and capacity-paginated model choices on one real delivered card', async () => {
      const { SettingsCards } = await import('../src/feishu/SettingsCards');
      const delivered = new Map<string, string>();
      mockClient.im.message.patch.mockImplementation(async (request: any) => {
        delivered.set(request.path.message_id, request.data.content); return {};
      });
      const send = vi.fn(async () => true);
      const cards = new SettingsCards({ ownsDevice: async () => true, available: () => true, send,
        update: (cardId, elements, header) => handler.updateApprovalCard(cardId, elements, header) });
      handler.settingsCards = cards;
      const modelMenu = {
        ...backendMenu(), kind: 'model', supportsReset: true,
        backends: ['claude', 'codex', 'opencode', 'kimi', 'zcode', 'pi', 'agy', 'dsh']
          .map(value => ({ value, label: value, installed: true })),
        choices: Array.from({ length: 12 }, (_, index) => ({ value: `model-${index}`, label: `Model ${index}` })),
      };
      const values = (card: any): string[] => {
        const found: string[] = [];
        const visit = (node: any) => {
          if (!node || typeof node !== 'object') return;
          if (node.tag === 'button' && node.behaviors?.[0]?.value?.op === 'apply') found.push(node.behaviors[0].value.value);
          for (const child of Object.values(node)) {
            if (Array.isArray(child)) child.forEach(visit);
            else if (child && typeof child === 'object') visit(child);
          }
        };
        visit(card);
        return found;
      };
      try {
        const prepared = cards.present({ openId: 'owner', deviceId: 'device', menu: modelMenu, requestMessageId: 'req-model' })!;
        const ok = await handler.finalizeStreamingMessage('root', prepared.elements, undefined, 'owner', undefined, undefined,
          undefined, 'thread-1', undefined, undefined, true, { bare: true, onDelivered: ids => prepared.deliver(ids) });
        expect(ok).toBe(true);
        const initial = JSON.parse(delivered.get('root')!);
        expect(values(initial)).toEqual(modelMenu.choices.map(choice => choice.value));
        expect(findButton(initial.body.elements, 'page')).toBeUndefined();
        const choice = findButton(initial.body.elements, 'apply');
        await handler.handleCardAction({ operator: { open_id: 'owner' }, context: { open_message_id: 'root' },
          action: { value: choice.behaviors[0].value } });
        const request = send.mock.calls[0][1];
        const choices = Array.from({ length: 30 }, (_, index) => ({
          value: `v-${index}-${'\u6a21'.repeat(500)}`, label: `Large ${index}`,
        }));
        await cards.resolve('device', { type: 'settings_result', messageId: request.messageId, openId: 'owner',
          threadId: 'thread-1', snapshotId: 'snap-1', success: true,
          menu: { ...modelMenu, snapshotId: 'snap-large', choices }, timestamp: Date.now() } as any);
        // Pending can already contain disabled navigation after repacking.
        // Wait for the replacement catalog, not merely a pagination caption.
        await vi.waitFor(() => expect(delivered.get('root')).toContain('Large 0'));
        const seen: string[] = [];
        for (let iteration = 0; iteration < choices.length; iteration++) {
          const content = delivered.get('root')!;
          const card = JSON.parse(content);
          expect((handler as any).countTaggedNodes(card)).toBeLessThanOrEqual(90);
          expect(Buffer.byteLength(content)).toBeLessThanOrEqual(16 * 1024);
          expect(content).not.toContain('switch_thread');
          seen.push(...values(card));
          const next = findButton(card.body.elements, 'page');
          if (!next || next.text.content !== 'Next ▶') break;
          await handler.handleCardAction({ operator: { open_id: 'owner' }, context: { open_message_id: 'root' },
            action: { value: next.behaviors[0].value } });
          await vi.waitFor(() => expect(delivered.get('root')).not.toBe(content));
        }
        expect(seen).toEqual(choices.map(choice => choice.value));
        expect(send).toHaveBeenCalledTimes(1);
        expect(mockClient.im.message.create).not.toHaveBeenCalled();
      } finally { cards.destroy(); }
    });

    it('rejects settings callbacks when no controller is attached or the card is unknown', async () => {
      const event = { operator: { open_id: 'owner' }, context: { open_message_id: 'card-x' },
        action: { value: { action: 'settings', id: 'menu-1', rev: 1, op: 'apply' } } };
      expect((await handler.handleCardAction(event))?.toast).toMatchObject({ type: 'error' });
      const { SettingsCards } = await import('../src/feishu/SettingsCards');
      const cards = new SettingsCards({ ownsDevice: async () => true, available: () => true,
        send: vi.fn(async () => true), update: vi.fn(async () => {}) });
      handler.settingsCards = cards;
      try {
        expect((await handler.handleCardAction(event))?.toast).toMatchObject({ type: 'error', content: expect.stringContaining('expired') });
      } finally {
        cards.destroy();
      }
    });
  });
});

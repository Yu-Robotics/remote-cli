import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@larksuiteoapi/node-sdk';
import { EXECUTION_HEADER_BYTES, executionHeader } from '../src/feishu/ExecutionHeader';
import { FeishuLongConnHandler } from '../src/feishu/FeishuLongConnHandler';

vi.mock('@larksuiteoapi/node-sdk');

describe('Execution headers', () => {
  it.each([
    ['running', 'blue', 'Running'], ['waiting', 'orange', 'Awaiting confirmation'],
    ['completed', 'green', 'Completed'], ['failed', 'red', 'Failed'],
    ['stopped', 'grey', 'Stopped'], ['skipped', 'grey', 'Skipped'], ['notSent', 'red', 'Not sent'],
    ['disconnected', 'grey', 'Disconnected'], ['interrupted', 'grey', 'Interrupted'],
  ] as const)('labels %s in plain text', (status, template, label) => {
    expect(executionHeader('thread-3', status)).toEqual({ template, title: { tag: 'plain_text', content: 'Thread 3 · ' + label } });
    expect(executionHeader('thread-3', status, 2)).toEqual({ template: 'grey', title: { tag: 'plain_text', content: 'Thread 3 · Part 2' } });
  });

  it('bounds titles, cleans controls, hides routing IDs and reserves the full encoded overhead', () => {
    for (const name of [undefined, 'Resolving thread...', '\t', '00000000-0000-0000-0000-000000000000']) {
      expect(executionHeader(name, 'running').title.content).toBe('Thread · Running');
    }
    expect(executionHeader('default', 'waiting').title.content).toBe('Default thread · Awaiting confirmation');
    expect(executionHeader('release\n\u202ereview', 'running').title.content).toBe('release review · Running');
    for (const name of ['🚀'.repeat(70), '"'.repeat(100), '\\'.repeat(80)]) {
      const header = executionHeader(name, 'waiting');
      expect(header.title.content).toBe(Array.from(name).slice(0, 39).join('') + '… · Awaiting confirmation');
      expect(Buffer.byteLength(JSON.stringify({ header }))).toBeLessThan(EXECUTION_HEADER_BYTES);
    }
  });
});

describe('Feishu execution card lifecycle', () => {
  const rows = (count: number) => Array.from({ length: count }, (_, index) => ({ tag: 'markdown', content: 'Line ' + index }));
  const activity = { source: 'plan' as const, text: 'Checking files' };
  const current = async () => true;
  const pages = new Map<string, any>();
  const writes: string[] = [];
  const save = (id: string, data: any) => { pages.set(id, JSON.parse(data.content)); writes.push(id); };
  const patch = vi.fn(async ({ path, data }: any) => { save(path.message_id, data); return { code: 0 }; });
  const create = vi.fn(async ({ data }: any) => {
    const id = 'p' + (pages.size + 1);
    save(id, data);
    return { code: 0, data: { message_id: id } };
  });
  let handler: FeishuLongConnHandler;
  const update = (count: number, live = false) =>
    handler.updateStreamingMessage('p1', rows(count), 'owner', 'thread-3', 'project', live ? activity : undefined);
  const finish = (count: number, success = true, options = {}) => handler.finalizeStreamingMessage(
    'p1', rows(count), undefined, 'owner', 'project', 'thread-3', undefined, undefined, undefined, undefined, success, options);
  const titles = () => [...pages.values()].map(card => card.header?.title.content);
  const title = (part: string) => 'Thread 3 · ' + part;

  beforeEach(async () => {
    pages.clear();
    writes.length = 0;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(Client).mockImplementation(() => ({ im: { message: { patch, create } } }) as any);
    handler = new FeishuLongConnHandler({ appId: 'fixture', appSecret: 'fixture', store: {} as any });
    handler.deviceLabel = () => 'Laptop';
    expect(await handler.sendStreamingStart('owner', 'Preparing', 'thread-3', 'project', 'task', undefined, 'device')).toBe('p1');
    expect(pages.get('p1').header).toEqual(executionHeader('thread-3', 'running'));
    expect(pages.get('p1').body.elements[0]).toMatchObject({ text_size: 'notation', content: expect.stringContaining('Laptop') });
    expect(JSON.stringify(pages.get('p1').body)).not.toContain('thread-3');
    writes.length = 0;
  });

  afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

  it.each([true, false])('retires each page exactly once and finalizes only the live tail (activity=%s)', async live => {
    expect(await update(191, live)).toBe(true);
    expect(titles()).toEqual(['Part 1', 'Running'].map(title));
    writes.length = 0;
    expect(await update(398, live)).toBe(true);
    expect(writes).toEqual(['p2', 'p3']);
    expect(titles()).toEqual(['Part 1', 'Part 2', 'Running'].map(title));
    expect(pages.get('p1').header.template).toBe('grey');
    expect(pages.get('p2').header.template).toBe('grey');
    writes.length = 0;
    expect(await finish(398)).toBe(true);
    expect(writes).toEqual(['p3']);
    expect(titles()).toEqual(['Part 1', 'Part 2', 'Completed'].map(title));
    expect(pages.get('p3').header.template).toBe('green');
    expect(await update(399, live)).toBe(false);
    await handler.updateExecutionStatus('p1', 'waiting', current);
    await handler.updateExecutionStatus('p1', 'disconnected', current);
    expect(writes).toEqual(['p3']);
    expect(handler['messageChains'].size).toBe(0);
    expect(handler['activityShells'].get('p1')).toEqual({ finishedAt: expect.any(Number) });
  });

  it.each([true, false])('clears a surplus tail on shrink before promoting an earlier page (activity=%s)', async live => {
    expect(await update(398, live)).toBe(true);
    writes.length = 0;
    expect(await update(5, live)).toBe(true);
    expect(writes).toEqual(['p3', 'p1']);
    expect(titles()).toEqual(['Running', 'Part 2', 'Part 3'].map(title));
    expect(JSON.stringify(pages.get('p3'))).toContain('Line 397');
    expect(JSON.stringify(pages.get('p3'))).not.toContain('Running');
    expect(await update(398, live)).toBe(true);
    expect(titles()).toEqual(['Part 1', 'Part 2', 'Running'].map(title));
    expect(await finish(5, false)).toBe(true);
    expect(titles()).toEqual(['Failed', 'Part 2', 'Part 3'].map(title));
  });

  it('retries a rejected archival patch before creating a continuation', async () => {
    patch.mockRejectedValueOnce(new Error('Test outage'));
    expect(await update(190)).toBe(false);
    expect(writes).toEqual([]);
    expect(await update(190)).toBe(true);
    expect(writes).toEqual(['p1', 'p2']);
    expect(titles()).toEqual(['Part 1', 'Running'].map(title));
  });

  it('recovers a failed continuation creation without repainting archived cards', async () => {
    create.mockRejectedValueOnce(new Error('Test outage'));
    expect(await update(190)).toBe(false);
    expect(writes).toEqual(['p1']);
    expect(await update(190)).toBe(true);
    expect(writes).toEqual(['p1', 'p2']);
    expect(titles()).toEqual(['Part 1', 'Running'].map(title));
  });

  it('follows approval and resumption on the actual tail without replaying its history', async () => {
    expect(await update(191, true)).toBe(true);
    writes.length = 0;
    await handler.updateExecutionStatus('p1', 'waiting', current);
    await handler.updateExecutionStatus('p1', 'waiting', current);
    expect(writes).toEqual(['p2']);
    expect(titles()).toEqual(['Part 1', 'Awaiting confirmation'].map(title));
    expect(JSON.stringify(pages.get('p2'))).not.toContain('Running');
    expect(await update(398, true)).toBe(true);
    expect(titles()).toEqual(['Part 1', 'Part 2', 'Awaiting confirmation'].map(title));
    expect(JSON.stringify(pages.get('p3'))).not.toContain('Running');
    await handler.updateExecutionStatus('p1', 'running', current);
    expect(pages.get('p3').header).toEqual(executionHeader('thread-3', 'running'));
    expect(JSON.stringify(pages.get('p3'))).toContain('Checking files');
    writes.length = 0;
    expect(await update(398, true)).toBe(true);
    expect(writes).toEqual([]);
  });

  it.each(['disconnected', 'interrupted'] as const)('retires only the confirmed tail on %s', async status => {
    expect(await update(398, true)).toBe(true);
    writes.length = 0;
    await handler.updateExecutionStatus('p1', status, current);
    expect(writes).toEqual(['p3']);
    expect(pages.get('p3').header).toEqual(executionHeader('thread-3', status));
    expect(JSON.stringify(pages.get('p3'))).not.toContain('Running');
    expect(JSON.stringify(pages.get('p3'))).toContain('Line 397');
    expect(await update(399)).toBe(false);
    expect(handler['messageChains'].size).toBe(0);
    expect(handler['activityShells'].get('p1')?.tail).toBeUndefined();
  });

  it('checks ownership at the last possible moment and releases revoked snapshots', async () => {
    const revoked = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    await handler.updateExecutionStatus('p1', 'disconnected', revoked);
    expect(revoked).toHaveBeenCalledTimes(2);
    expect(writes).toEqual([]);
    expect(handler['activityShells'].get('p1')?.tail).toBeUndefined();
  });

  it.each([
    [true, {}, 'completed'], [false, {}, 'failed'], [false, { requestCancelled: true }, 'stopped'],
    [false, { skippedBeforeAdmission: true }, 'skipped'], [false, { interrupted: true }, 'interrupted'],
    [true, { requestCancelled: true }, 'completed'],
  ] as const)('renders terminal states from explicit signals (%s, %j)', async (success, options, state) => {
    expect(await finish(1, success, options)).toBe(true);
    expect(pages.get('p1').header).toEqual(executionHeader('thread-3', state));
  });

  it('leaves settings controllers and scheduled placeholders in charge of their own presentation', async () => {
    expect(await finish(1, true, { bare: true })).toBe(true);
    expect(pages.get('p1')).toEqual({ schema: '2.0', body: { elements: rows(1) } });
    expect(await handler.sendStreamingStart('owner', 'Scheduled result', 'thread-3', 'project', 'task', rows(1))).toBe('p2');
    expect(pages.get('p2')).not.toHaveProperty('header');
    await handler.sendStreamingStart('owner', 'Thread controls', undefined, undefined, undefined, undefined, 'device', null);
    expect(pages.get('p3')).not.toHaveProperty('header');
    expect(handler['activityShells'].has('p3')).toBe(false);
  });
});

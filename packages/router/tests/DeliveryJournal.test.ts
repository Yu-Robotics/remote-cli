import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { DeliveryJournal } from '../src/utils/DeliveryJournal';
import { deliveryEvent, startDeliveryJournal, taskCorrelation } from '../src/utils/DeliveryDiagnostics';

describe('Router delivery journal', () => {
  let directory: string;
  let file: string;
  beforeEach(async () => {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'delivery-journal-')));
    file = path.join(directory, 'delivery.jsonl');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('preserves correlated events across restarts without retaining arbitrary text or identifiers', async () => {
    const task = taskCorrelation('private-message');
    const stop = startDeliveryJournal(directory);
    deliveryEvent('private-event', { task });
    deliveryEvent('card_content_recovery', { card: task, action: 'split', index: 1, count: 1, body: 'private-preview' });
    deliveryEvent('card_content_recovery', { action: 'private-action' });
    deliveryEvent('card_delivery', { task, card: 'private-card', operation: 'finalize', status: 'failure',
      apiCode: 123, traceId: 'private-trace', payload: { text: 'private-content' }, category: 'private-error' });
    deliveryEvent('task_finalization_failed', { task, stage: 'card', elapsedMs: 5001, reason: 'private-reason' });
    await stop();
    const stopAgain = startDeliveryJournal(directory);
    deliveryEvent('resume_ack_send', { task, success: true, acceptedLocally: true });
    await stopAgain();
    deliveryEvent('socket_close');
    const raw = await fs.readFile(file, 'utf8');
    expect(raw).not.toContain('private');
    expect(raw.trim().split('\n').map(line => JSON.parse(line))).toEqual([
      { at: expect.any(Number), event: 'card_content_recovery', card: task, action: 'split', index: 1, count: 1 },
      { at: expect.any(Number), event: 'card_content_recovery' },
      { at: expect.any(Number), event: 'card_delivery', task, operation: 'finalize', status: 'failure', apiCode: 123 },
      { at: expect.any(Number), event: 'task_finalization_failed', task, stage: 'card', elapsedMs: 5001 },
      { at: expect.any(Number), event: 'resume_ack_send', task, success: true, acceptedLocally: true },
    ]);
    if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o077).toBe(0);
  });

  it('rotates whole records within two bounded files', async () => {
    const writer = new DeliveryJournal(directory, 150);
    for (let sequence = 1; sequence <= 10; sequence++) {
      writer.write('card_attempt', { sequence });
      await writer.flush();
    }
    expect((await fs.readdir(directory)).sort()).toEqual(['delivery.jsonl', 'delivery.jsonl.1']);
    const sequences: number[] = [];
    for (const name of [file + '.1', file]) {
      const data = await fs.readFile(name, 'utf8');
      expect(Buffer.byteLength(data)).toBeLessThanOrEqual(150);
      for (const line of data.trim().split('\n')) sequences.push(JSON.parse(line).sequence);
    }
    expect(sequences.at(-1)).toBe(10);
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
  });

  it('survives an unavailable file and restricts warning volume and queued writes', async () => {
    await fs.mkdir(file);
    const writer = new DeliveryJournal(directory);
    writer.write('socket_close', {});
    await writer.flush();
    await fs.rmdir(file);
    for (let count = 0; count < 600; count++) writer.write('stream_progress', { count });
    await writer.flush();
    expect((await fs.readFile(file, 'utf8')).trim().split('\n')).toHaveLength(512);
    expect(console.warn).toHaveBeenCalledOnce();
  });
});

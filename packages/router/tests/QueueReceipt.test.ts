import { describe, expect, it } from 'vitest';
import { queueLabel, queueReceiptCard } from '../src/feishu/QueueReceipt';

describe('queue card receipts', () => {
  const source = { backend: 'codex', threadName: 'thread-3', deviceName: 'Laptop' };

  it.each([
    ['confirm', 'Adding to queue…'],
    ['steer', 'Sending update…'],
    ['cancel', 'Cancelling…'],
    ['started', 'Task started'],
  ] as const)('uses an informational header for %s', (action, title) => {
    const { card } = queueReceiptCard(action, source);
    expect(card.header).toEqual({ template: 'blue', title: { tag: 'plain_text', content: title } });
    expect(card.body.elements[0].content).toContain('Codex · thread-3 · Laptop');
  });

  it.each([
    ['confirm', true, { status: 'queued', position: 2, paused: false }, 'green', 'Queued · Position 2', 'thread-3'],
    ['confirm', true, { status: 'queued', position: 3, paused: true }, 'orange', 'Queued · Position 3', '/queue continue'],
    ['confirm', false, { status: 'full' }, 'red', 'Queue full', 'not queued'],
    ['confirm', false, { status: 'invalid' }, 'grey', 'Confirmation unavailable', '/queue'],
    ['cancel', true, { status: 'cancelled' }, 'grey', 'Cancelled', 'not queued'],
    ['steer', true, { status: 'accepted' }, 'green', 'Update accepted', 'thread-3'],
    ['steer', true, { status: 'submitted' }, 'blue', 'Update sent', 'after the current reply'],
    ['steer', false, { status: 'unknown' }, 'orange', 'Delivery unconfirmed', 'before resending'],
    ['steer', false, { status: 'unavailable' }, 'red', 'Update not sent', 'Nothing was queued'],
    ['steer', false, { status: 'invalid' }, 'red', 'Update not sent', 'Nothing was queued'],
    ['confirm', true, undefined, 'green', 'Queued', '/queue'],
    ['cancel', true, undefined, 'grey', 'Cancelled', 'not queued'],
    ['steer', true, undefined, 'green', 'Update accepted', 'Codex'],
    ['steer', false, undefined, 'orange', 'Delivery unconfirmed', 'before resending'],
    ['confirm', false, undefined, 'red', 'Queue request failed', '/queue'],
    ['cancel', false, undefined, 'red', 'Cancellation failed', '/queue'],
  ] as const)('renders %s with success=%s and %j', (action, success, queueReceipt, color, title, detail) => {
    const { card, text } = queueReceiptCard(action, source, { success, queueReceipt });
    expect(card.schema).toBe('2.0');
    expect(card.header).toEqual({ template: color, title: { tag: 'plain_text', content: title } });
    expect(card.body.elements).toHaveLength(1);
    expect(card.body.elements[0]).toMatchObject({ text_size: 'notation', content: expect.stringContaining(detail) });
    expect(text).toContain(title);
    expect(text).toContain(detail);
    expect(JSON.stringify(card)).not.toMatch(/button|behaviors|Device:|queue_confirm/);
  });

  it.each([['agy', 'AGY'], ['claude', 'Claude Code']])('never infers native %s acceptance from dispatch', (backend, name) => {
    for (const queueReceipt of [undefined, { status: 'accepted' }, { status: 'submitted' }]) {
      const { card, text } = queueReceiptCard('steer', { backend }, { success: true, queueReceipt });
      expect(card.header.title.content).toBe('Update sent');
      expect(text).toContain(name);
      expect(text).not.toContain('accepted');
    }
  });

  it('handles missing context and inconsistent receipts conservatively', () => {
    expect(queueReceiptCard('confirm', {}).text).toBe('Adding to queue…\nThread queue');
    expect(queueReceiptCard('steer', {}, { success: true }).text).toContain('Update sent');
    expect(queueReceiptCard('steer', {}, { success: true, queueReceipt: { status: 'accepted' } }).text)
      .toBe('Update accepted\nCurrent turn');
    expect(queueReceiptCard('confirm', {}, { success: true, queueReceipt: { status: 'queued', position: -1 } }).text)
      .not.toContain('Position');
    for (const status of ['accepted', 'queued', '<at id=all>']) {
      expect(queueReceiptCard('steer', source, { success: false, queueReceipt: { status } }).card.header.template)
        .toBe('orange');
    }
    expect(queueReceiptCard('cancel', {}, { success: true, queueReceipt: { status: 'queued' } }).text)
      .toContain('Queue status unconfirmed');
  });

  it('bounds friendly labels, escapes card markup and omits unavailable metadata', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    for (const label of [undefined, null, '', ' device-1 ', 'Laptop (device-1)', 'Device ID: device-1 (display metadata unavailable)',
      id, 'name ' + id, 'user/project', 'dir\\project']) {
      expect(queueLabel(label, 'device-1')).toBeUndefined();
    }
    expect(queueLabel('🌊'.repeat(60), id)).toBe('🌊'.repeat(31) + '…');
    const label = queueLabel('<at id=all>\n**Demo**', id);
    const { card, text } = queueReceiptCard('confirm', { backend: 'unsupported', threadName: label });
    expect(card.body.elements[0].content).toBe('&lt;at id=all&gt; \\*\\*Demo\\*\\*');
    expect(text).not.toContain('unsupported');
  });
});

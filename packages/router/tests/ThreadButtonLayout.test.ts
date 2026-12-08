import { describe, expect, it } from 'vitest';
import { backendLabel, buttonRows, newThreadPresentation, orderThreadsForDisplay, packButtonRuns,
  threadButtonLabel } from '../src/feishu/ThreadButtonLayout';
import { cardNodes, withinCardBudget } from '../src/binding/AdaptiveDeviceLayout';
import { MAX_THREADS, type ThreadSummary } from '../src/types';

const button = (index: number) => ({ tag: 'button', text: { tag: 'plain_text', content: `Thread ${index}` },
  behaviors: [{ type: 'callback', value: { token: `token-${index}` } }] });

describe('shared thread button presentation', () => {
  it.each([0, 1, 3, 4, 11])('packs %i controls into complete auto-width rows without changing callbacks', count => {
    const buttons = Array.from({ length: count }, (_, i) => button(i));
    const rows = buttonRows(buttons);
    expect(rows).toHaveLength(Math.ceil(count / 3));
    for (const row of rows) {
      expect(row).toMatchObject({ tag: 'column_set', flex_mode: 'stretch' });
      expect(row.columns.length).toBeLessThanOrEqual(3);
      for (const column of row.columns) expect(column).toMatchObject({ tag: 'column', width: 'auto' });
    }
    const unpacked = rows.flatMap(row => row.columns.flatMap((column: any) => column.elements));
    unpacked.forEach((value, i) => expect(value).toBe(buttons[i]));
    expect(cardNodes(rows)).toBe(count * 3 + rows.length);
  });

  it('preserves nonbutton boundaries and already packed rows', () => {
    const caption = { tag: 'markdown', content: 'Workstation' }, row = buttonRows([button(3)])[0];
    const elements = packButtonRuns([button(0), button(1), caption, button(2), row]);
    expect(elements).toEqual([buttonRows([button(0), button(1)])[0], caption, buttonRows([button(2)])[0], row]);
    expect(packButtonRuns(elements)).toEqual(elements);
  });

  it('sorts numbered slots without moving custom names or mutating the source inventory', () => {
    const names = ['default', 'thread-10', 'Review', 'thread-2', 'thread-1', 'thread-two'];
    const threads = names.map(name => ({ id: name, name, status: 'idle' as const }));
    expect(orderThreadsForDisplay(threads).map(thread => thread.name))
      .toEqual(['default', 'thread-1', 'Review', 'thread-2', 'thread-10', 'thread-two']);
    expect(threads.map(thread => thread.name)).toEqual(names);
  });

  it.each(Object.entries({ claude: 'Claude', agy: 'AGY', codex: 'Codex', opencode: 'OpenCode',
    kimi: 'Kimi', zcode: 'ZCode', pi: 'Pi', dsh: 'DSH' }))('keeps the %s backend label', (backend, label) => {
    expect(backendLabel(backend as NonNullable<ThreadSummary['backend']>)).toBe(label);
    expect(threadButtonLabel({ id: 'one', name: 'thread-2', status: 'idle', workspaceName: 'Workshop',
      backend: backend as ThreadSummary['backend'] }, true)).toBe(`✓ 2 · Workshop · ${label}`);
  });

  it('supports legacy summaries without workspace or backend', () => {
    expect(threadButtonLabel({ id: 'one', name: 'default', status: 'idle' }, false)).toBe('default');
    expect(threadButtonLabel({ id: 'one', name: 'default', status: 'idle', backend: '__proto__' as any }, false)).toBe('default');
    expect(threadButtonLabel({ id: 'two', name: 'Review', status: 'idle', backend: 'codex' }, false)).toBe('Review · Codex');
  });

  it.each([
    [MAX_THREADS - 1, false, false, '+ New', false],
    [10, false, false, '+ New', false],
    [19, false, false, '+ New', false],
    [20, false, false, '+ New (max)', true],
    [MAX_THREADS, false, false, '+ New (max)', true],
    [MAX_THREADS + 1, false, false, '+ New (max)', true],
    [MAX_THREADS, false, true, '+ New', false],
    [0, true, true, '+ New', true],
    [MAX_THREADS, true, false, '+ New (max)', true],
  ])('preserves New semantics for count=%i offline=%s stale=%s', (count, offline, stale, label, disabled) => {
    expect(newThreadPresentation(count as number, offline as boolean, stale as boolean)).toEqual({ label, disabled });
  });

  it('counts column and text wrappers and UTF-8 bytes at exact row boundaries', () => {
    const rows = buttonRows([button(0), button(1), { ...button(2), text: { tag: 'plain_text', content: '\u{1f680}'.repeat(80) } }]);
    const bytes = Buffer.byteLength(JSON.stringify(rows));
    expect(cardNodes(rows)).toBe(10);
    expect(withinCardBudget(rows, 10, bytes)).toBe(true);
    expect(withinCardBudget(rows, 9, bytes)).toBe(false);
    expect(withinCardBudget(rows, 10, bytes - 1)).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { MAX_THREADS } from '../src/types';
import { parseThreadActivity, threadActivityRow } from '../src/feishu/ThreadActivity';

describe('thread activity display', () => {
  const now = Date.UTC(2026, 0, 1, 16, 37);
  const running = { id: 'five', name: 'thread-5', status: 'running' as const };
  const waiting = { id: 'three', name: 'thread-3', status: 'waiting' as const };

  it('uses the same numbering as the buttons and only the three display states', () => {
    const active = parseThreadActivity([running, waiting, { ...running, name: 'thread-2', id: 'two' }])!;
    expect(threadActivityRow(active, now)).toEqual({ tag: 'markdown', text_size: 'notation',
      content: "<font color='grey'>Running #2, #5 · Waiting #3 · As of 16:37 UTC</font>" });
    expect(threadActivityRow([waiting], now)?.content).toContain("grey'>Waiting #3 · As of ");
    expect(threadActivityRow(parseThreadActivity([])!, now)).toBeUndefined();
  });

  it('keeps named threads, drops unrelated fields and bounds long lists without hiding the other group', () => {
    const named = parseThreadActivity([{ ...running, name: 'default', command: 'ignored' }, { ...waiting, name: 'my-app' }])!;
    expect(named[0]).toEqual({ id: 'five', name: 'default', status: 'running' });
    expect(threadActivityRow(named, now)?.content).toContain('Running default · Waiting my-app');
    const many = Array.from({ length: MAX_THREADS - 1 }, (_, index) =>
      ({ ...running, id: String(index), name: 'abc'.repeat(9) + index }));
    expect(threadActivityRow([...many, waiting], now)?.content).toContain('+18 · Waiting #3');
  });

  it('rejects invalid snapshots atomically, including duplicate or markup-bearing names', () => {
    for (const value of [null, {}, [null], [running, running], [waiting, { ...running, name: 'thread-3' }],
      [{ ...running, id: '' }], [{ ...running, id: 'x'.repeat(201) }], [{ ...running, name: '' }],
      [{ ...waiting, status: 'idle' }], [{ ...waiting, name: '<at id=all>' }], [{ ...waiting, name: 'a\nb' }],
      Array.from({ length: MAX_THREADS + 1 }, (_, i) => ({ ...running, name: String(i), id: String(i) }))]) {
      expect(parseThreadActivity(value)).toBeUndefined();
    }
  });
});

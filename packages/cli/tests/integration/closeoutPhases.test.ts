import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloseoutPhases } from './closeoutPhases';

describe('closeout fixture deadlines', () => {
  afterEach(() => vi.useRealTimers());

  it('allows counted serial phases beyond the old total deadline while bounding each phase', async () => {
    vi.useFakeTimers();
    const phases = new CloseoutPhases(30_000, () => undefined);
    const original = (async () => {
      for (let stage = 0; stage < 5; stage++) {
        await phases.observe('synthetic-stage', () => new Promise(resolve => setTimeout(resolve, 20_000)));
      }
      return 'settled';
    })();
    const legacy = Promise.race([original, new Promise(resolve => setTimeout(() => resolve('old deadline'), 90_000))]);
    const watched = phases.wait(original);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await legacy).toBe('old deadline');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await watched).toBe('settled');
    expect(phases.events.filter(event => event.event === 'complete')).toHaveLength(5);
    phases.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails a stalled phase without cancelling or losing the original operation', async () => {
    vi.useFakeTimers();
    const phases = new CloseoutPhases(100, () => undefined);
    let release!: () => void;
    const original = phases.observe('capture', () => new Promise<void>(resolve => { release = resolve; }));
    const failed = expect(phases.wait(original)).rejects.toThrow(/Closeout.*(phase|progress)/);
    await vi.advanceTimersByTimeAsync(101);
    await failed;
    expect(() => phases.assertOpen()).toThrow();
    expect(phases.events.some(event => event.event === 'complete')).toBe(false);
    release();
    await original;
    expect(phases.events.some(event => event.event === 'complete')).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds a phase even when unrelated phase receipts keep arriving', async () => {
    vi.useFakeTimers();
    const phases = new CloseoutPhases(100, () => undefined);
    let release!: () => void;
    const original = phases.observe('capture', () => new Promise<void>(resolve => { release = resolve; }));
    const failed = expect(phases.wait(original)).rejects.toThrow('capture');
    await vi.advanceTimersByTimeAsync(50);
    phases.start('other')();
    await vi.advanceTimersByTimeAsync(51);
    await failed;
    release(); await original;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves original rejection and clears timers on close', async () => {
    const phases = new CloseoutPhases(100, () => undefined);
    const failure = new Error('Synthetic owned operation failed');
    await expect(phases.observe('capture', async () => { throw failure; })).rejects.toBe(failure);
    expect(phases.events.at(-1)?.event).toBe('failed');
    phases.close();
    expect(() => phases.assertOpen()).toThrow('draining');
    expect(phases.start('late')()).toBeUndefined();
  });
});

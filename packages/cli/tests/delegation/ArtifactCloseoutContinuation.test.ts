import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactCloseoutContinuation, waitForArtifactCloseout } from '../../src/delegation/ArtifactCloseoutContinuation';
import type { DelegationCloseoutIssue } from '../../src/delegation/DelegationManager';
import { getEventListeners } from 'node:events';

const issue = (taskId: string): DelegationCloseoutIssue => ({ taskId, backend: 'codex', status: 'pending' });

describe('artifact closeout continuation pacing', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('paces repeated checks with a capped delay independently of attempt accounting', () => {
    const continuation = new ArtifactCloseoutContinuation();
    expect(Array.from({ length: 9 }, () => continuation.nextDelay([issue('one')]))).toEqual(
      [0, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    for (let i = 0; i < 100; i++) expect(continuation.nextDelay([issue('one')])).toBe(30000);
  });

  it('does not treat reordering, changed status, or additional workers as resolved obligations', () => {
    const continuation = new ArtifactCloseoutContinuation();
    expect(continuation.nextDelay([issue('one')])).toBe(0);
    expect(continuation.nextDelay([issue('one'), issue('two')])).toBe(1000);
    expect(continuation.nextDelay([issue('two'), { ...issue('one'), status: 'unavailable' }])).toBe(2000);
    expect(continuation.nextDelay([issue('two')])).toBe(0);
    expect(continuation.nextDelay([issue('two')])).toBe(1000);
    expect(continuation.nextDelay([])).toBe(0);
    expect(continuation.nextDelay([issue('three')])).toBe(0);
  });

  it('keeps attempt debt across overlapping batches, disappearance, and metadata changes', () => {
    const continuation = new ArtifactCloseoutContinuation();
    expect(continuation.recordOffered([issue('a'), issue('b'), issue('a')]).batchMaxAttempt).toBe(1);
    expect(continuation.recordOffered([issue('b'), issue('c')]).attemptsByTaskId.get('c')).toBe(1);
    continuation.nextDelay([]);
    expect(continuation.exhausted([{ ...issue('b'), status: 'unavailable', backend: 'agy', outputCommit: 'changed' }]))
      .toHaveLength(1);
    expect(continuation.attemptsFor('a')).toBe(1);
    const offer = continuation.recordOffered([issue('c')]);
    expect(offer.batchMaxAttempt).toBe(2);
    expect(offer.totalContinuations).toBe(3);
    expect(() => continuation.recordOffered([issue('b'), issue('fresh')])).toThrow('exhausted');
    expect(continuation.attemptsFor('fresh')).toBe(0);
    expect(continuation.recordOffered([issue('fresh')]).totalContinuations).toBe(4);
  });

  it('deduplicates with strict recovery precedence regardless of input order', () => {
    const continuation = new ArtifactCloseoutContinuation();
    const statuses: DelegationCloseoutIssue['status'][] = ['pending', 'recovery', 'unavailable', 'manual-recovery', 'workspace-quarantined'];
    for (let last = 0; last < statuses.length; last++) {
      const issues = statuses.slice(0, last + 1).map(status => ({ ...issue('a'), status }));
      for (const values of [issues, [...issues].reverse()]) {
        const snapshot = continuation.partition(values);
        expect([...snapshot.actionable, ...snapshot.manual, ...snapshot.quarantined]).toEqual([{ ...issue('a'), status: statuses[last] }]);
      }
    }
    for (const status of ['manual-recovery', 'workspace-quarantined'] as const) {
      expect(() => continuation.recordOffered([{ ...issue('a'), status }, issue('b')])).toThrow('Only actionable');
      expect(continuation.attemptsFor('b')).toBe(0);
    }
    expect(() => continuation.recordOffered([])).toThrow('Only actionable');
    expect(continuation.recordOffered([issue('b')]).totalContinuations).toBe(1);
  });

  it('allows 26 offered continuations but blocks the next fresh artifact without spending its debt', () => {
    const continuation = new ArtifactCloseoutContinuation();
    for (let i = 0; i < 26; i++) {
      expect(continuation.totalLimitReached()).toBe(false);
      expect(continuation.recordOffered([issue(`task-${i}`)]).totalContinuations).toBe(i + 1);
    }
    expect(continuation.totalLimitReached()).toBe(true);
    expect(() => continuation.recordOffered([issue('fresh')])).toThrow('exhausted');
    expect(continuation.attemptsFor('fresh')).toBe(0);
    expect(continuation.exhausted([issue('fresh')])).toEqual([]);
  });

  it('releases its timer and listener on normal completion', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const waiting = waitForArtifactCloseout(1000, controller.signal);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    await waiting;
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it.each(['before', 'during'])('settles cancellation %s the wait without leaving a timer', async timing => {
    vi.useFakeTimers();
    const controller = new AbortController();
    if (timing === 'before') controller.abort();
    const waiting = waitForArtifactCloseout(30000, controller.signal);
    const cancelled = expect(waiting).rejects.toThrow('cancelled');
    controller.abort();
    await cancelled;
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('supports callers without a cancellation signal', async () => {
    vi.useFakeTimers();
    const waiting = waitForArtifactCloseout(1000);
    await vi.advanceTimersByTimeAsync(1000);
    await waiting;
    expect(vi.getTimerCount()).toBe(0);
  });
});

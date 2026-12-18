import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadActivity, type ActiveThread } from '../src/client/ThreadActivity';

describe('thread activity publisher', () => {
  let active: ActiveThread[];
  const read = vi.fn(() => active);
  const send = vi.fn(() => true);
  let publisher: ThreadActivity;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    active = [];
    publisher = new ThreadActivity(read, send);
  });
  afterEach(() => { publisher.configure(false); vi.useRealTimers(); });

  it('sends replacements only on changes, with no sampling while idle or disconnected', () => {
    publisher.wake();
    publisher.sample();
    expect(read).not.toHaveBeenCalled();
    publisher.configure(true);
    expect(send).toHaveBeenCalledWith({ type: 'thread_activity', active: [] });
    expect(vi.getTimerCount()).toBe(0);
    active = [{ id: 'one', name: 'thread-2', status: 'running' }];
    publisher.wake();
    publisher.wake();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(5000);
    expect(send).toHaveBeenCalledTimes(2);
    active[0].status = 'waiting';
    vi.advanceTimersByTime(1000);
    expect(send).toHaveBeenCalledTimes(3);
    publisher.configure(false);
    expect(vi.getTimerCount()).toBe(0);
    publisher.configure(true);
    expect(send).toHaveBeenCalledTimes(4);
    active = [];
    vi.advanceTimersByTime(1000);
    expect(send).toHaveBeenLastCalledWith({ type: 'thread_activity', active: [] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries rejected observations without replaying intermediate activity', () => {
    read.mockImplementationOnce(() => { throw new Error('unavailable'); });
    send.mockReturnValueOnce(false);
    publisher.configure(true);
    active = [{ id: 'one', name: 'default', status: 'waiting' }];
    vi.advanceTimersByTime(1000);
    active = [];
    vi.advanceTimersByTime(1000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith({ type: 'thread_activity', active: [] });
    expect(vi.getTimerCount()).toBe(0);
  });
});

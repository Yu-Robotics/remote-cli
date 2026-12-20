import { taskCorrelation } from '../src/client/TaskDiagnostics';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskRecovery } from '../src/client/TaskRecovery';

describe('TaskRecovery', () => {
  const task = { messageId: 'm1', openId: 'u1', threadId: 't1', threadName: 'default',
    backend: 'claude', cwd: '/workspace', preview: 'Review this change' };
  let send: ReturnType<typeof vi.fn>;
  let recovery: TaskRecovery;
  const stream = (chunk: string, messageId = 'm1') => ({ type: 'stream', messageId, streamType: 'text', chunk });
  const result = (messageId = 'm1') => ({ type: 'response', messageId, success: true, output: 'entire transcript' });
  const resumes = () => send.mock.calls.map(([message]) => message).filter(message => message.type === 'task_resume');
  const acknowledge = (message = resumes().at(-1), success = true) => recovery.acknowledge({
    type: 'task_resume_ack', messageId: message.messageId, recoveryId: message.taskResume.recoveryId,
    state: message.taskResume.state, success,
  });

  beforeEach(() => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.useFakeTimers();
    send = vi.fn();
    recovery = new TaskRecovery(send);
    recovery.registered(true);
    recovery.track(task);
  });
  afterEach(() => { recovery.destroy(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it('correlates bounded stream progress and terminal timing without logging text', () => {
    const events = (event: string) => vi.mocked(console.info).mock.calls.map(call => call[1] as any).filter(e => e.event === event);
    const stream = { type: 'stream', messageId: 'm1', chunk: 'private-sentinel' };
    recovery.send(stream);
    recovery.send(stream);
    vi.advanceTimersByTime(30_000);
    recovery.send(stream);
    const lastFrameAt = Date.now();
    vi.advanceTimersByTime(100);
    recovery.send({ type: 'response', messageId: 'm1', success: true });
    expect(events('stream_progress').map(e => e.frames)).toEqual([1, 3]);
    expect(events('result_send')[0]).toMatchObject({ frames: 3, lastFrameAt, sentAt: lastFrameAt + 100 });
    vi.advanceTimersByTime(15_000);
    expect(events('task_resume_send')[0]).toMatchObject({ reason: 'result_ack_timeout', resultAgeMs: 15_000 });
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain('private-sentinel');
  });

  it('diagnoses the shared receipt deadline while still connected without replaying output', () => {
    const events = (event: string) => vi.mocked(console.info).mock.calls.map(call => call[1] as any).filter(e => e.event === event);
    recovery.send({ ...result(), output: 'private-output-sentinel' });
    vi.advanceTimersByTime(10_000);
    recovery.track({ ...task, messageId: 'm2', preview: 'private-prompt-sentinel' });
    recovery.send(result('m2'));
    const armed = events('result_receipt_timer_armed')[0];
    expect(events('result_receipt_timer_armed')).toHaveLength(1);
    expect(events('result_receipt_timer_reused')[0]).toMatchObject({ timer: armed.timer, armedAt: armed.armedAt, connected: true });
    vi.advanceTimersByTime(4999);
    expect(resumes()).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(events('result_receipt_timer_fired')[0].firedAt - armed.armedAt).toBe(15_000);
    expect(events('task_resume_send')[0]).toMatchObject({ reason: 'result_ack_timeout', connected: true, task: taskCorrelation('m1') });
    expect(events('result_send')[0]).toMatchObject({ acceptedLocally: true, connected: true, task: taskCorrelation('m1') });
    expect(events('recovery_disconnected')).toHaveLength(0);
    acknowledge();
    expect(events('resume_ack_received')[0].success).toBe(true);
    recovery.acknowledge({ type: 'task_result_ack', messageId: 'm2' });
    expect(events('result_ack_received')[0]).toMatchObject({ task: taskCorrelation('m2'), trackedResult: true });
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toMatch(/private-output-sentinel|private-prompt-sentinel|entire transcript|Review this change/);
    expect(resumes().every(message => message.output === undefined)).toBe(true);
  });

  it('distinguishes reconnect recovery and rejected local sends and tolerates logging failure', () => {
    const events = () => vi.mocked(console.info).mock.calls.map(call => call[1] as any);
    send.mockImplementationOnce(() => { throw new Error('credential-sentinel'); });
    expect(recovery.send(result())).toBe(false);
    expect(events()).toContainEqual(expect.objectContaining({ event: 'result_send', acceptedLocally: false }));
    recovery.registered(true, 8);
    expect(events()).toContainEqual(expect.objectContaining({ event: 'task_resume_send', reason: 'connection_loss', connectionEpoch: 8 }));
    expect(JSON.stringify(events())).not.toContain('credential-sentinel');
    vi.mocked(console.info).mockImplementation(() => { throw new Error('unavailable logger'); });
    expect(() => acknowledge()).not.toThrow();
    expect(recovery.hasPendingResults()).toBe(false);
  });

  it('drops disconnected output and waits for a recovery card before resuming new output', () => {
    recovery.send(stream('before'));
    recovery.disconnected();
    for (let index = 0; index < 1000; index++) recovery.send(stream('lost output'));
    recovery.registered(true);
    recovery.send(stream('card not ready'));
    expect(send.mock.calls.map(([message]) => message.chunk).filter(Boolean)).toEqual(['before']);
    expect(resumes()).toHaveLength(1);
    expect(resumes()[0]).toMatchObject({ messageId: 'm1', taskResume: { state: 'running', cwd: '/workspace' } });
    acknowledge();
    recovery.send(stream('after'));
    recovery.send({ type: 'stream', messageId: 'm1', streamType: 'plan_mode', planContent: 'old plan' });
    recovery.send({ type: 'structured', messageId: 'm1', content: 'old body' });
    recovery.send(result());
    expect(send.mock.calls.map(([message]) => message.chunk).filter(Boolean)).toEqual(['before', 'after']);
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'response', success: true, output: undefined });
    expect(JSON.stringify(send.mock.calls)).not.toMatch(/lost output|card not ready|old plan|old body|entire transcript/);
    recovery.acknowledge({ type: 'task_result_ack', messageId: 'm1' });
    expect(recovery.hasPendingResults()).toBe(false);
  });

  it('reports local acceptance and task readiness without acknowledging remote delivery', () => {
    expect(recovery.canSendTaskOutput('m1')).toBe(true);
    expect(recovery.send(stream('before'))).toBe(true);
    recovery.disconnected();
    expect(recovery.canSendTaskOutput('m1')).toBe(false);
    expect(recovery.send(stream('disconnected'))).toBe(false);
    recovery.registered(true);
    expect(recovery.canSendTaskOutput('m1')).toBe(false);
    expect(recovery.send(stream('waiting for card'))).toBe(false);
    acknowledge();
    expect(recovery.canSendTaskOutput('m1')).toBe(true);
    expect(recovery.send(stream('after'))).toBe(true);
    expect(recovery.send({ type: 'structured', messageId: 'm1', content: 'old aggregate' })).toBe(false);
    send.mockImplementationOnce(() => { throw new Error('Synthetic transport error'); });
    expect(recovery.send(stream('failed'))).toBe(false);
    expect(recovery.canSendTaskOutput('m1')).toBe(false);
  });

  it('retains a bounded copy of terminal model metadata, without unrelated fields or a transcript', () => {
    const executionMetadata = { backend: 'claude', model: 'reported-model', modelSource: 'reported', effortSource: 'unknown', extra: 'discarded' };
    recovery.disconnected();
    recovery.send({ ...result(), executionMetadata });
    executionMetadata.model = 'later-model';
    recovery.registered(true);
    const received = resumes().at(-1).taskResume.executionMetadata;
    expect(received).toMatchObject({ backend: 'claude', model: 'reported-model', modelSource: 'reported', effortSource: 'unknown' });
    expect(received).not.toHaveProperty('extra');
    expect(JSON.stringify(resumes())).not.toContain('entire transcript');
  });

  it('recovers negotiated basename hints without output replay and takes an immutable copy', () => {
    recovery.registered(true, 1, true);
    recovery.disconnected();
    const attachmentHints = { generation: 3, names: ['report.csv', 'source.go', 'report.csv'] };
    recovery.send({ ...result(), attachmentHints });
    attachmentHints.names[0] = 'changed.csv';
    recovery.registered(true, 2, true);
    expect(resumes().at(-1).taskResume.attachmentHints).toEqual({ generation: 3, names: ['report.csv', 'source.go'] });
    expect(JSON.stringify(resumes())).not.toContain('entire transcript');
    acknowledge();
    expect(recovery.hasPendingResults()).toBe(false);
  });

  it('drops hints for old peers and invalid path metadata without retaining it for replay', () => {
    recovery.send({ ...result(), attachmentHints: { generation: 0, names: ['report.csv'] } });
    expect(send.mock.calls.at(-1)?.[0]).not.toHaveProperty('attachmentHints');
    recovery.registered(true, 2, true);
    recovery.send({ ...result(), attachmentHints: { generation: 0, names: ['hidden/report.csv'] } });
    expect(send.mock.calls.at(-1)?.[0]).not.toHaveProperty('attachmentHints');
    recovery.disconnected();
    recovery.send({ ...result(), attachmentHints: { generation: 1, names: ['report.csv'] } });
    recovery.registered(true, 3, false);
    expect(resumes().at(-1).taskResume).not.toHaveProperty('attachmentHints');
  });

  it('carries completion hints when a result arrives during recovery card creation', () => {
    recovery.registered(true, 1, true);
    recovery.disconnected();
    recovery.registered(true, 2, true);
    expect(resumes().at(-1).taskResume.state).toBe('running');
    recovery.send({ ...result(), attachmentHints: { generation: 2, names: ['report.csv'] } });
    acknowledge();
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'response', output: undefined,
      attachmentHints: { generation: 2, names: ['report.csv'] } });
  });

  it('does not retain model metadata attributed to another backend', () => {
    recovery.disconnected();
    recovery.send({ ...result(), executionMetadata: { backend: 'codex', model: 'wrong', modelSource: 'reported', effortSource: 'default' } });
    recovery.registered(true);
    expect(resumes().at(-1).taskResume).not.toHaveProperty('executionMetadata');
  });

  it.each([true, false])('reports an offline terminal state without its transcript (success=%s)', success => {
    recovery.disconnected();
    recovery.send({ ...result(), success, error: success ? undefined : 'Backend failed' });
    expect(recovery.hasPendingResults()).toBe(true);
    recovery.registered(true);
    expect(resumes()[0].taskResume).toMatchObject({ state: success ? 'completed' : 'failed',
      error: success ? undefined : 'Backend failed' });
    expect(JSON.stringify(resumes())).not.toContain('entire transcript');
    acknowledge();
    expect(recovery.hasPendingResults()).toBe(false);
  });

  it('serializes recovery for tasks that started offline, including completion during card creation', () => {
    recovery.disconnected();
    recovery.track({ ...task, messageId: 'm2', threadId: 't2' });
    recovery.send({ type: 'queue_started', messageId: 'm2', queueStarted: { preview: 'queued task' } });
    recovery.registered(true);
    recovery.send(result());
    expect(resumes()).toHaveLength(1);
    acknowledge();
    expect(send.mock.calls.map(([message]) => message.type)).toEqual(['task_resume', 'response', 'task_resume']);
    expect(resumes()[1].messageId).toBe('m2');
    acknowledge();
    recovery.acknowledge({ type: 'task_result_ack', messageId: 'm1' });
    recovery.send(stream('next task output', 'm2'));
    expect(send.mock.calls.at(-1)?.[0].chunk).toBe('next task output');
  });

  it('retries failed or unacknowledged recovery without changing its identity', () => {
    recovery.disconnected();
    recovery.registered(true);
    acknowledge(undefined, false);
    vi.advanceTimersByTime(30000); // first backoff: 2 × RETRY_DELAY
    vi.advanceTimersByTime(15000); // wait for the second request's acknowledgement
    expect(resumes()).toHaveLength(2);
    vi.advanceTimersByTime(60000); // second backoff: 4 × RETRY_DELAY
    expect(resumes()).toHaveLength(3);
    expect(new Set(resumes().map(message => message.taskResume.recoveryId)).size).toBe(1);
    acknowledge();
    vi.advanceTimersByTime(15000);
    expect(resumes()).toHaveLength(3);
  });

  it('backs off repeated recovery failures instead of retrying at a fixed interval', () => {
    recovery.disconnected();
    recovery.registered(true);
    acknowledge(undefined, false);
    vi.advanceTimersByTime(15000);
    expect(resumes()).toHaveLength(1); // backed off: no retry yet at the old fixed delay
    vi.advanceTimersByTime(15000); // 30s total — first backoff retry fires
    expect(resumes()).toHaveLength(2);
    acknowledge(undefined, false);
    vi.advanceTimersByTime(59000); // next delay is 60s
    expect(resumes()).toHaveLength(2);
    vi.advanceTimersByTime(1000);
    expect(resumes()).toHaveLength(3);
    acknowledge(); // a successful ack resets the backoff
    recovery.disconnected();
    recovery.registered(true);
    acknowledge(undefined, false);
    vi.advanceTimersByTime(15000);
    expect(resumes()).toHaveLength(4);
  });

  it('does not let ongoing output bypass recovery backoff', () => {
    recovery.disconnected();
    recovery.registered(true);
    acknowledge(undefined, false);
    for (let index = 0; index < 100; index++) recovery.send(stream('discarded while waiting'));
    recovery.send(result());
    expect(resumes()).toHaveLength(1);
    vi.advanceTimersByTime(29999);
    expect(resumes()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(resumes()).toHaveLength(2);
    expect(resumes()[1].taskResume.state).toBe('completed');
    expect(JSON.stringify(send.mock.calls)).not.toMatch(/discarded while waiting|entire transcript/);
    acknowledge();
    expect(recovery.hasPendingResults()).toBe(false);
  });

  it('allows more than twenty successful reconnections for the same running task', () => {
    for (let index = 0; index < 25; index++) {
      recovery.disconnected();
      recovery.registered(true);
      expect(resumes()).toHaveLength(index + 1);
      acknowledge();
      recovery.send(stream(`visible-${index}`));
      expect(send.mock.calls.at(-1)?.[0].chunk).toBe(`visible-${index}`);
    }
    recovery.send(result());
    expect(send.mock.calls.at(-1)?.[0].output).toBeUndefined();
  });

  it('retains output isolation after exhausting recovery and can recover on a later connection', () => {
    recovery.disconnected();
    recovery.registered(true);
    for (let index = 0; index < 25; index++) {
      acknowledge(undefined, false);
      vi.advanceTimersByTime(300000);
    }
    expect(resumes()).toHaveLength(20);
    const callsAfterExhaustion = send.mock.calls.length;
    recovery.send(stream('must not escape after exhaustion'));
    recovery.send({ type: 'structured', messageId: 'm1', content: 'old body' });
    recovery.send(result());
    vi.advanceTimersByTime(600000);
    expect(send).toHaveBeenCalledTimes(callsAfterExhaustion);
    expect(recovery.hasPendingResults()).toBe(false);
    recovery.disconnected();
    recovery.registered(true);
    expect(resumes()).toHaveLength(21);
    expect(resumes().at(-1).taskResume.state).toBe('completed');
    expect(JSON.stringify(send.mock.calls)).not.toMatch(/must not escape|old body|entire transcript/);
    acknowledge();
    expect(recovery.hasPendingResults()).toBe(false);
  });

  it('continues recovering another task after one task exhausts its recovery budget', () => {
    recovery.track({ ...task, messageId: 'm2', threadId: 't2' });
    recovery.disconnected();
    recovery.registered(true);
    for (let index = 1; index <= 20; index++) {
      expect(resumes().at(-1).messageId).toBe('m1');
      acknowledge(undefined, false);
      if (index < 20) vi.advanceTimersToNextTimer();
    }
    expect(resumes().at(-1).messageId).toBe('m2');
    acknowledge();
    recovery.send(stream('second task continues', 'm2'));
    expect(send.mock.calls.at(-1)?.[0].chunk).toBe('second task continues');
  });

  it('ignores an acknowledgement from an earlier connection', () => {
    recovery.disconnected(); recovery.registered(true);
    const stale = resumes()[0];
    recovery.disconnected(); recovery.registered(true);
    acknowledge(stale);
    recovery.send(stream('too early'));
    expect(send.mock.calls.at(-1)?.[0].type).toBe('task_resume');
    acknowledge();
    recovery.send(stream('current'));
    expect(send.mock.calls.at(-1)?.[0].chunk).toBe('current');
  });

  it('keeps retrying terminal status when its result receipt is lost', () => {
    recovery.send(result());
    vi.advanceTimersByTime(15000);
    expect(resumes()[0].taskResume.state).toBe('completed');
    recovery.acknowledge({ type: 'task_result_ack', messageId: 'm1' });
    expect(recovery.hasPendingResults()).toBe(false);
    vi.advanceTimersByTime(15000);
    expect(resumes()).toHaveLength(1);
  });

  it('does not confuse a delayed running acknowledgement with a retried completion', () => {
    recovery.disconnected(); recovery.registered(true);
    const running = resumes()[0];
    recovery.send(result());
    vi.advanceTimersByTime(15000);
    vi.advanceTimersByTime(30000);
    expect(resumes().at(-1).taskResume.state).toBe('completed');
    acknowledge(running);
    expect(recovery.hasPendingResults()).toBe(true);
    acknowledge();
    expect(recovery.hasPendingResults()).toBe(false);
  });

  it('bounds retained terminal metadata and expires it after a long outage', () => {
    recovery.disconnected();
    for (let index = 0; index < 105; index++) {
      const messageId = `finished-${index}`;
      recovery.track({ ...task, messageId, preview: 'x'.repeat(10000) });
      recovery.send({ ...result(messageId), success: false, error: 'e'.repeat(10000) });
    }
    recovery.registered(true);
    acknowledge(); // The original running task.
    for (let index = 0; index < 100; index++) acknowledge();
    expect(resumes()).toHaveLength(101);
    expect(resumes()[1].messageId).toBe('finished-5');
    expect(resumes()[1].taskResume.preview.length).toBe(240);
    expect(resumes()[1].taskResume.error.length).toBe(500);
    recovery.disconnected();
    recovery.send(result());
    vi.advanceTimersByTime(25 * 60 * 60 * 1000);
    expect(recovery.hasPendingResults()).toBe(false);
  });

  it('maintains legacy delivery when the Router does not advertise recovery', () => {
    recovery.registered(false);
    recovery.send(result());
    expect(send).toHaveBeenCalledWith(result());
    expect(recovery.hasPendingResults()).toBe(false);
    recovery.track({ ...task, messageId: 'm2' });
    recovery.disconnected();
    recovery.track(task);
    recovery.send(result());
    recovery.registered(false);
    recovery.send(stream('legacy', 'm2'));
    expect(resumes()).toHaveLength(0);
    expect(send.mock.calls.at(-1)?.[0].chunk).toBe('legacy');
    expect(recovery.hasPendingResults()).toBe(false);
  });

  it('retains status if the socket fails while sending', () => {
    send.mockImplementationOnce(() => { throw new Error('socket closed'); });
    expect(() => recovery.send(result())).not.toThrow();
    recovery.registered(true);
    expect(resumes()[0].taskResume.state).toBe('completed');
  });
});

describe('TaskRecovery explicit request cancellation signal', () => {
  const task = { messageId: 'm1', openId: 'u1', threadId: 't1', threadName: 'default',
    backend: 'claude', cwd: '/workspace', preview: 'Review this change' };
  let send: ReturnType<typeof vi.fn>;
  let recovery: TaskRecovery;
  const resumes = () => send.mock.calls.map(([message]) => message).filter(message => message.type === 'task_resume');
  const acknowledge = (message = resumes().at(-1), success = true) => recovery.acknowledge({
    type: 'task_resume_ack', messageId: message.messageId, recoveryId: message.taskResume.recoveryId,
    state: message.taskResume.state, success,
  });

  beforeEach(() => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.useFakeTimers();
    send = vi.fn();
    recovery = new TaskRecovery(send);
    recovery.registered(true);
    recovery.track(task);
  });
  afterEach(() => { recovery.destroy(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it('preserves request cancellation on a metadata-only terminal failed task_resume', () => {
    recovery.disconnected();
    recovery.send({ type: 'response', messageId: 'm1', success: false, output: 'private transcript',
      error: 'Request cancelled by conversation recovery.', requestCancelled: true });
    expect(recovery.hasPendingResults()).toBe(true);
    recovery.registered(true);

    const resume = resumes()[0];
    expect(resume.taskResume).toMatchObject({ state: 'failed',
      error: 'Request cancelled by conversation recovery.', requestCancelled: true });
    expect(resume.taskResume).not.toHaveProperty('output');
    expect(JSON.stringify(resumes())).not.toContain('private transcript');
    acknowledge();
    expect(recovery.hasPendingResults()).toBe(false);
  });

  it('preserves request cancellation on the result emitted after a running resume acknowledgement', () => {
    recovery.disconnected();
    recovery.registered(true);
    expect(resumes()[0].taskResume.state).toBe('running');
    expect(resumes()[0].taskResume).not.toHaveProperty('requestCancelled');

    expect(recovery.send({ type: 'response', messageId: 'm1', success: false, output: 'private transcript',
      error: 'Request cancelled by conversation recovery.', requestCancelled: true })).toBe(false);
    acknowledge();

    const emitted = send.mock.calls.at(-1)?.[0];
    expect(emitted).toMatchObject({ type: 'response', messageId: 'm1', success: false,
      error: 'Request cancelled by conversation recovery.', requestCancelled: true, output: undefined });
    expect(JSON.stringify(send.mock.calls)).not.toContain('private transcript');
    recovery.acknowledge({ type: 'task_result_ack', messageId: 'm1' });
    expect(recovery.hasPendingResults()).toBe(false);
  });

  it.each([
    ['a successful response marked requestCancelled', { type: 'response', messageId: 'm1', success: true, output: 'Done', requestCancelled: true }],
    ['a failed response marked false', { type: 'response', messageId: 'm1', success: false, error: 'Backend failed', requestCancelled: false }],
    ['a failed response marked with a string', { type: 'response', messageId: 'm1', success: false, error: 'Backend failed', requestCancelled: 'true' }],
    ['a failed response marked with a number', { type: 'response', messageId: 'm1', success: false, error: 'Backend failed', requestCancelled: 1 }],
    ['an ordinary failed response', { type: 'response', messageId: 'm1', success: false, error: 'Backend failed' }],
  ])('does not preserve cancellation metadata for %s', (_label, response) => {
    recovery.disconnected();
    recovery.send(response);
    recovery.registered(true);
    expect(resumes()[0].taskResume).not.toHaveProperty('requestCancelled');
    expect(resumes()[0].taskResume.state).toBe(response.success ? 'completed' : 'failed');
    acknowledge();
  });

  it('keeps the normal response shape when cancellation metadata does not qualify', () => {
    for (const response of [
      { type: 'response', messageId: 'untracked', success: true, output: 'Done', requestCancelled: true },
      { type: 'response', messageId: 'untracked', success: false, error: 'Backend failed', requestCancelled: false },
      { type: 'response', messageId: 'untracked', success: false, error: 'Backend failed', requestCancelled: 'true' },
      { type: 'response', messageId: 'untracked', success: false, error: 'Backend failed' },
    ]) {
      recovery.send(response);
      const sent = send.mock.calls.at(-1)?.[0];
      expect(sent).toMatchObject({ type: 'response', messageId: 'untracked', success: response.success });
      expect(sent).not.toHaveProperty('requestCancelled');
    }
  });

  it('does not mark a successful result emitted after a running resume acknowledgement', () => {
    recovery.disconnected();
    recovery.registered(true);
    recovery.send({ type: 'response', messageId: 'm1', success: true, output: 'private transcript', requestCancelled: true });
    acknowledge();
    const emitted = send.mock.calls.at(-1)?.[0];
    expect(emitted).toMatchObject({ type: 'response', messageId: 'm1', success: true, output: undefined });
    expect(emitted).not.toHaveProperty('requestCancelled');
    expect(JSON.stringify(send.mock.calls)).not.toContain('private transcript');
    recovery.acknowledge({ type: 'task_result_ack', messageId: 'm1' });
  });
});

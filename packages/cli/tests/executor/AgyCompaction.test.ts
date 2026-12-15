import { describe, expect, it } from 'vitest';
import { AgyCompaction, AgyInputRejection, isAgyContextOverflow, supportsAgyCompaction } from '../../src/executor/agy/AgyCompaction';
import type { TranscriptRecord } from '../../src/scheduling/agy/transcript';

const prior: TranscriptRecord[] = [
  { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Synthetic reply' },
];
const input = (text: string, step_index = 1) => ({
  step_index, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
  content: '<USER_REQUEST>\n' + text + '\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nSynthetic\n</ADDITIONAL_METADATA>',
});
const checkpoint = { step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', content: 'Synthetic compacted context' };
const pre = { initialNumSteps: 2, invocationNum: 0 };
const stop = { fullyIdle: true, continuationActive: false, terminationReason: 'TERMINAL_CUSTOM_HOOK', error: '' };
const overflow = 'generating and executing: INVALID_ARGUMENT (code 400): The input token count (1234567) exceeds the maximum number of tokens allowed (1048576).';

describe('AGY compaction receipts', () => {
  it.each(['1.5.31', 'v1.5.32+build.1', '1.6.0', '2.0.0'])('admits verified and later release versions (%s)', version => {
    expect(supportsAgyCompaction(version)).toBe(true);
  });
  it.each([undefined, 'unknown', '1.5', '1.5.30', '1.5.31-beta', '0.9.99'])('rejects unverified builds (%s)', version => {
    expect(supportsAgyCompaction(version)).toBe(false);
  });
  it('requires the new explicit command and its own idle system checkpoint, even after a step gap', () => {
    const receipt = new AgyCompaction(prior);
    const rows = [...prior, input('/compact', 3)];
    expect(receipt.accept('PreInvocation', { ...pre, initialNumSteps: 4 }, rows)).toEqual({});
    expect(receipt.confirmed).toBe(false);
    receipt.accept('Stop', stop, [...rows, { ...checkpoint, step_index: 4 }]);
    expect(receipt.confirmed).toBe(true);
    receipt.accept('Stop', stop, [...rows, { ...checkpoint, step_index: 4 }]);
    expect(receipt.confirmed).toBe(false);
  });
  it.each([{ content: undefined }, { tool_calls: [{}] }, { step_index: 0 }, { source: 'MODEL' }])(
    'terminates a malformed or reused command before inference %j', changed => {
      const receipt = new AgyCompaction(prior);
      const row = { ...input('/compact'), ...changed };
      expect(receipt.accept('PreInvocation', { ...pre, initialNumSteps: row.step_index + 1 }, [...prior, row]))
        .toEqual({ terminationBehavior: 'terminate' });
      expect(receipt.confirmed).toBe(false);
    });
  it.each([
    { source: 'MODEL' }, { type: 'PLANNER_RESPONSE' }, { content: ' ' }, { status: 'RUNNING' },
    { tool_calls: [{}] }, { step_index: 4 },
  ])('rejects a contradictory checkpoint %j', changed => {
    const receipt = new AgyCompaction(prior), rows = [...prior, input('/compact')];
    receipt.accept('PreInvocation', pre, rows);
    receipt.accept('Stop', stop, [...rows, { ...checkpoint, ...changed }]);
    expect(receipt.confirmed).toBe(false);
  });
  it.each([{ fullyIdle: false }, { continuationActive: true }, { error: 'failed' }, { terminationReason: 'NO_TOOL_CALL' }])(
    'rejects a contradictory Stop %j', changed => {
      const receipt = new AgyCompaction(prior), rows = [...prior, input('/compact')];
      receipt.accept('PreInvocation', pre, rows);
      receipt.accept('Stop', { ...stop, ...changed }, [...rows, checkpoint]);
      expect(receipt.confirmed).toBe(false);
    });
  it.each(['missing', 'stale', 'wrong command', 'wrong invocation', 'changed input', 'rewritten history', 'extra tool', 'model output'])(
    'refuses a checkpoint with %s', mode => {
      const receipt = new AgyCompaction(prior);
      const rows = [...prior, input(mode === 'wrong command' ? '/compact extra' : '/compact')];
      if (mode !== 'missing') receipt.accept('PreInvocation', mode === 'wrong invocation' ? { ...pre, invocationNum: 2 } : pre, rows);
      if (mode === 'changed input') rows[1] = input('changed');
      if (mode === 'rewritten history') rows[0] = { ...prior[0], content: 'edited' };
      if (mode === 'extra tool') expect(receipt.accept('PreToolUse', {}, rows)).toMatchObject({ decision: 'deny' });
      if (mode === 'model output') receipt.accept('PostInvocation', pre, rows);
      receipt.accept('Stop', stop, mode === 'stale' ? prior : [...rows, checkpoint]);
      expect(receipt.confirmed).toBe(false);
    });
});

describe('AGY provider input rejection', () => {
  it.each(['exact', 'echo', 'unexpected', 'response', 'unguided'])('qualifies a native guided prompt only with matching text (%s)', mode => {
    const prompt = mode === 'unguided' ? 'task' : 'Use /schedule list as a fallback.\n\nUser request:\ntask';
    const suffix = mode === 'exact' ? '' : mode === 'unexpected' ? '/compact' : '/schedule';
    const proof = new AgyInputRejection(prior, prompt);
    const rows = [...prior, input(prompt + suffix)];
    proof.observe('PreInvocation', pre, rows);
    if (mode === 'response') expect(proof.consumeWarning('Model reply')).toBe(false);
    proof.observe('Stop', { ...stop, terminationReason: 'ERROR', error: overflow }, rows);
    expect(proof.consumeWarning('\n\u26a0 The input token count (1234567) exceeds the maximum number of tokens allowed (1048576).\n'))
      .toBe(mode === 'exact' || mode === 'echo');
    expect(proof.confirmed(overflow)).toBe(mode === 'exact' || mode === 'echo');
  });
  it.each(['Unexpected output', '\u26a0 Prompt too long', undefined])('invalidates a rejection on conflicting late output (%s)', text => {
    const proof = new AgyInputRejection(prior, 'task');
    const rows = [...prior, input('task')];
    proof.observe('PreInvocation', pre, rows);
    proof.observe('Stop', { ...stop, terminationReason: 'ERROR', error: overflow }, rows);
    expect(proof.confirmed(overflow)).toBe(true);
    expect(proof.consumeWarning(text)).toBe(false);
    expect(proof.confirmed(overflow)).toBe(false);
    expect(proof.contradicted).toBe(true);
  });
  it.each([overflow, 'Prompt too long: 100 tokens', 'context_length_exceeded', 'Maximum context length is 8000 tokens'])(
    'recognizes native input limits (%s)', error => expect(isAgyContextOverflow(error)).toBe(true));
  it.each(['maximum output tokens', 'MAX_ITERATIONS', 'request timed out', 'rate limit exceeded'])(
    'excludes unrelated limits (%s)', error => expect(isAgyContextOverflow(error)).toBe(false));
  it.each(['clean', 'prior tool', 'second invocation', 'reply', 'permission', 'history', 'not idle', 'wrong input', 'duplicate Stop'])(
    'requires one untouched invocation (%s)', mode => {
      const proof = new AgyInputRejection(prior, 'task');
      const rows = [...prior, input(mode === 'wrong input' ? 'other' : 'task')];
      proof.observe('SessionStart', {}, rows);
      proof.observe('PreInvocation', pre, rows);
      if (mode === 'prior tool') proof.observe('PreToolUse', {}, rows);
      if (mode === 'second invocation') proof.observe('PreInvocation', pre, rows);
      if (mode === 'reply') rows.push(prior[0]);
      if (mode === 'permission') proof.invalidate();
      if (mode === 'history') rows[0] = { ...prior[0], content: 'changed input' };
      const errorStop = { ...stop, fullyIdle: mode !== 'not idle', terminationReason: 'ERROR', error: overflow };
      proof.observe('Stop', errorStop, rows);
      if (mode === 'duplicate Stop') proof.observe('Stop', errorStop, rows);
      expect(proof.confirmed(overflow)).toBe(mode === 'clean');
      expect(proof.confirmed('Other error')).toBe(false);
    });
});

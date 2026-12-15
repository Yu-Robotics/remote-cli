import { isDeepStrictEqual } from 'node:util';
import type { HookDecision, HookPayload } from '../../scheduling/agy/AgySessionSchedules';
import type { TranscriptRecord } from '../../scheduling/agy/transcript';

/** AGY 1.5.31 is the first build verified with both the command and the typed checkpoint receipt. */
export function supportsAgyCompaction(version?: string): boolean {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)(?:\+[\w.-]+)?$/.exec(version ?? '');
  return !!parts && (+parts[1] > 1 || +parts[1] === 1 && (+parts[2] > 5 || +parts[2] === 5 && +parts[3] >= 31));
}

function explicitInput(row: TranscriptRecord | undefined, text: string): boolean {
  const request = '<USER_REQUEST>\n' + text + '\n</USER_REQUEST>';
  return row?.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT' && row.status === 'DONE'
    && !row.tool_calls?.length && (row.content === request || !!row.content?.startsWith(request + '\n<ADDITIONAL_METADATA>'));
}

function idleStop(payload: HookPayload): boolean {
  return payload.fullyIdle === true && payload.continuationActive === false;
}

/** Native /compact emits PreInvocation and a custom Stop, without a model reply or PostInvocation. */
export class AgyCompaction {
  private input?: TranscriptRecord;
  private stopped = false;
  private invalid = false;
  constructor(private readonly prior: TranscriptRecord[]) {}
  get confirmed(): boolean { return this.stopped && !this.invalid; }
  invalidate(): void { this.invalid = true; }

  accept(event: string, payload: HookPayload, rows: TranscriptRecord[]): HookDecision {
    const input = rows[this.prior.length];
    if (!this.invalid && !this.stopped && isDeepStrictEqual(rows.slice(0, this.prior.length), this.prior)) {
      if (event === 'PreInvocation' && !this.input && rows.length === this.prior.length + 1
        && explicitInput(input, '/compact') && input.step_index > (this.prior.at(-1)?.step_index ?? -1)
        && payload.invocationNum === 0 && payload.initialNumSteps === input.step_index + 1) {
        this.input = input;
        return {};
      }
      const checkpoint = rows.at(-1);
      if (event === 'Stop' && this.input && isDeepStrictEqual(input, this.input) && rows.length === this.prior.length + 2
        && idleStop(payload) && payload.terminationReason === 'TERMINAL_CUSTOM_HOOK' && payload.error === ''
        && checkpoint?.step_index === input.step_index + 1 && checkpoint.source === 'SYSTEM'
        && checkpoint.type === 'CHECKPOINT' && checkpoint.status === 'DONE'
        && !checkpoint.tool_calls?.length && checkpoint.content?.trim()) {
        this.stopped = true;
        return {};
      }
    }
    this.invalidate();
    return event === 'PreToolUse' ? { decision: 'deny', reason: 'AGY context compaction cannot run tools.' }
      : event === 'PreInvocation' ? { terminationBehavior: 'terminate' } : {};
  }
}

/** Match native input-limit errors only. Output limits, transport failures and assistant text cannot authorize replay. */
export function isAgyContextOverflow(error: string): boolean {
  return /\b(?:prompt (?:is )?too long|context_length_exceeded|input token count \([\d,]+\) exceeds the maximum number of tokens allowed|maximum context length is [\d,]+ tokens)\b/i.test(error);
}

/** A retry needs an idle error before even one model response, tool, or additional invocation. */
export class AgyInputRejection {
  private input?: TranscriptRecord[];
  private error?: string;
  private invalid = false;
  private warned = false;
  constructor(private readonly prior: TranscriptRecord[], private readonly prompt: string) {}
  invalidate(): void { this.invalid = true; }
  get contradicted(): boolean { return this.invalid && this.error !== undefined; }
  // AGY echoes the provider's error after Stop. Only consume that exact warning.
  consumeWarning(text?: string): boolean {
    const warning = text?.trim().match(/^\u26a0\ufe0f?\s+(.+)$/)?.[1];
    if (!this.invalid && !this.warned && warning && isAgyContextOverflow(warning) && this.error?.endsWith(warning)) {
      this.warned = true;
      return true;
    }
    this.invalidate();
    return false;
  }
  confirmed(error: string): boolean { return !this.invalid && this.error === error; }
  observe(event: string, payload: HookPayload, rows: TranscriptRecord[]): void {
    if (this.invalid) return;
    if (event === 'SessionStart' && !this.input) return;
    // AGY 1.5.31 can echo the /schedule mention in Remote CLI's guidance
    // at the end of the same USER_REQUEST. Never accept an arbitrary suffix.
    const row = rows.at(-1);
    if (event === 'PreInvocation' && !this.input && payload.invocationNum === 0 && rows.length === this.prior.length + 1
      && row && payload.initialNumSteps === row.step_index + 1 && (explicitInput(row, this.prompt)
        || this.prompt.includes('/schedule list') && explicitInput(row, this.prompt + '/schedule'))) {
      this.input = rows.slice();
      return;
    }
    if (event === 'Stop' && this.input && !this.error && idleStop(payload) && payload.terminationReason === 'ERROR'
      && typeof payload.error === 'string' && isAgyContextOverflow(payload.error)
      && isDeepStrictEqual(rows, this.input) && isDeepStrictEqual(rows.slice(0, -1), this.prior)) {
      this.error = payload.error;
      return;
    }
    this.invalidate();
  }
}

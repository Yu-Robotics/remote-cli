import type { AcpConfigOption, AcpSessionResult } from '../acp/AcpTypes';
import type { AcpSessionSetup } from '../acp/AcpClient';

const SETTINGS = ['model', 'thought_level', 'mode', 'setting'] as const;
const REASONS = ['missing-control', 'invalid-effort', 'native-rejection', 'unknown-model',
  'authentication-required', 'timeout', 'confirmation-mismatch', 'unknown'] as const;
const RPC_CODES = [-32700, -32600, -32601, -32602, -32603, -32000] as const;
type Setting = typeof SETTINGS[number];
type Reason = typeof REASONS[number];
interface Failure { setting: Setting; reason: Reason; rpc?: number }
const failures = new WeakMap<object, Readonly<Failure>>();

/** Inspect data properties only; never evaluate native getters or stringify data. */
function field(value: unknown, key: string): unknown {
  try { return value && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined; }
  catch { return undefined; }
}
const allowedCode = (code: unknown): number | undefined =>
  typeof code === 'number' && RPC_CODES.some(value => value === code) ? code : undefined;

function render(failure: Readonly<Failure>): string {
  const explanations: Record<Reason, string> = {
    'missing-control': 'Native AGY did not advertise one well-formed control for this setting.',
    'invalid-effort': 'The requested effort is not supported locally. Supported efforts: low, medium, high.',
    'native-rejection': 'Native AGY rejected the control request; the specific reason is not recognized.',
    'unknown-model': 'Native AGY explicitly reported that the requested model is unknown or unavailable.',
    'authentication-required': 'Native AGY reported an authentication failure. Check AGY sign-in before retrying.',
    timeout: 'The setting request timed out; its outcome is unconfirmed.',
    'confirmation-mismatch': 'The native reply did not confirm the requested selection. This does not establish model unavailability.',
    unknown: 'The setting failed for an unrecognized reason; its outcome is unknown.',
  };
  const action = failure.reason === 'authentication-required' ? '' : failure.reason === 'missing-control'
    ? ' Check native AGY support for this control before retrying.' : failure.setting === 'model'
    ? failure.reason === 'unknown-model'
      ? ' Refresh /model and choose an available model explicitly; native confirmation is still required.'
      : ' Refresh /model and inspect the current native setting before retrying.'
    : failure.setting === 'thought_level' ? ' Refresh /effort and check the native setting before retrying.'
    : ' Check the advertised native controls before retrying.';
  return `AGY ACP ${failure.setting} selection could not be confirmed (reason=${failure.reason}${failure.rpc === undefined ? '' : `, rpc=${failure.rpc}`}). ${explanations[failure.reason]}${action} No prompt was sent.`;
}

function renderStartup(failure: Readonly<Failure>): string {
  return `AGY ACP startup failed (stage=session-settings, reason=${failure.reason}). ${render(failure)}`;
}

export class AgySessionSettingsError extends Error {
  readonly stage: Setting;
  readonly reason: Reason;
  readonly rpcCode?: number;
  constructor(stage: Setting, reason: Reason = 'unknown', rpc?: number) {
    // Constructors can also be called from untyped code. Only fixed values escape.
    const failure: Failure = { setting: SETTINGS.some(v => v === stage) ? stage : 'setting',
      reason: REASONS.some(v => v === reason) ? reason : 'unknown', rpc: allowedCode(rpc) };
    super(render(failure));
    this.name = 'AgySessionSettingsError';
    this.stage = failure.setting; this.reason = failure.reason; this.rpcCode = failure.rpc;
    failures.set(this, Object.freeze(failure));
  }
}

/** Re-render internal metadata rather than trusting mutable Error.message/properties. */
export function agySettingsDiagnostic(error: unknown, startup = false): string | undefined {
  const failure = error && typeof error === 'object' ? failures.get(error) : undefined;
  if (!failure) return;
  return startup === true ? renderStartup(failure) : render(failure);
}

/** The original default was unavailable before a reset request could be sent. */
export class AgyModelDefaultUnavailable extends Error {
  constructor() { super('AGY native setting default is unavailable.'); }
}

/** Reject only known failures with no outstanding model change. */
export function rejectedAgyModelDiagnostic(error: unknown): string | undefined {
  if (error instanceof AgyModelDefaultUnavailable) return 'AGY native setting default is unavailable.';
  const failure = error && typeof error === 'object' ? failures.get(error) : undefined;
  if (failure?.setting === 'model' && failure.reason === 'unknown-model' && failure.rpc === -32602) {
    return render(failure);
  }
}

/** Preserve only explicit native statements and numeric RPC identity, never RPC data. */
export function agyNativeSettingsError(setting: Setting, error: unknown): AgySessionSettingsError {
  const existing = error && typeof error === 'object' ? failures.get(error) : undefined;
  if (existing) return new AgySessionSettingsError(existing.setting, existing.reason, existing.rpc);
  const code = field(error, 'code');
  const message = field(error, 'rpcMessage');
  const nativeReply = typeof code === 'number' && Number.isSafeInteger(code) && typeof message === 'string';
  let reason: Reason = nativeReply ? 'native-rejection' : 'unknown';
  if (nativeReply && message.length <= 4096) {
    if (/^(?:Authentication required|Authentication failed|Not logged in)(?:[.:]|$)/i.test(message)) reason = 'authentication-required';
    else if (setting === 'model' && /^(?:Unknown model(?: ID)?|Model (?:is )?(?:unknown|unavailable)|Requested model (?:is )?(?:unknown|unavailable))(?:[.:]|$)/i.test(message)) reason = 'unknown-model';
    else if (/^(?:Request timed out|Request timeout|Timeout)(?:[.:]|$)/i.test(message)) reason = 'timeout';
  } else {
    const local = field(error, 'message');
    if (typeof local === 'string' && /^(?:ACP session\/set_config_option timed out after [0-9]+ms|ACP initial session setup timed out\.)$/.test(local)) reason = 'timeout';
  }
  return new AgySessionSettingsError(setting, reason, allowedCode(code));
}

// Settings cards receive strings, not Error objects. Accept complete canonical messages only.
const canonicalMessages = new Set<string>();
for (const setting of SETTINGS) for (const reason of REASONS) for (const rpc of [undefined, ...RPC_CODES]) {
  const message = render({ setting, reason, rpc });
  canonicalMessages.add(message);
  canonicalMessages.add(renderStartup({ setting, reason, rpc }));
}
export function canonicalAgySettingsFailure(message: unknown): string | undefined {
  if (typeof message !== 'string' || message.length > 1024) return;
  if (canonicalMessages.has(message)) return message;
  const boundary = message.indexOf(' AGY ACP startup failed (stage=cleanup,');
  if (boundary < 0 || !canonicalMessages.has(message.slice(0, boundary))) return;
  // A cleanup failure remains visible, but cannot smuggle arbitrary suffix text.
  const cleanup = /^ AGY ACP startup failed \(stage=cleanup, reason=(?:initialization-failed|authentication-required|unsupported-argument|unsupported-setting|timeout|native-helper-unavailable|process-not-found|permission-denied|process-exited)(?:, rpc=-(?:32700|32600|32601|32602|32603|32000))?(?:, system=(?:ENOENT|EACCES|EPERM|EADDRINUSE))?\)\.$/;
  return cleanup.test(message.slice(boundary)) ? message : undefined;
}

function selection(session: AcpSessionResult, category: 'model' | 'thought_level' | 'mode'): AcpConfigOption | undefined {
  if (!Array.isArray(session?.configOptions)) return;
  const matches = session.configOptions.filter(option => option && (option.category === category || option.id === category));
  if (matches.length !== 1) return;
  const option = matches[0];
  return option.type === 'select' && typeof option.id === 'string' && option.id.length > 0
    && typeof option.currentValue === 'string' ? option : undefined;
}

/** Confirm native state from control replies, including AGY model/thought-level
 * slug aliases. Never infer success from an RPC acknowledgement alone. */
export async function applyAgySessionSettings(session: AcpSessionResult,
  configure: Parameters<AcpSessionSetup>[1], requested: { model?: string; effort?: string; mode?: string }): Promise<string | undefined> {
  let state = session;
  let model = selection(session, 'model')?.currentValue;
  if (requested.model !== undefined) {
    try {
      const option = selection(state, 'model');
      if (!option) throw new AgySessionSettingsError('model', 'missing-control');
      state = await configure(option.id, requested.model);
      model = selection(state, 'model')?.currentValue;
      const thought = selection(state, 'thought_level')?.currentValue;
      if (!model || model !== requested.model && !(thought && ['low', 'medium', 'high', 'xhigh'].includes(thought)
        && requested.model === `${model}-${thought}`)) throw new AgySessionSettingsError('model', 'confirmation-mismatch');
    } catch (error) { throw agyNativeSettingsError('model', error); }
  }
  if (requested.effort !== undefined) {
    try {
      const option = selection(state, 'thought_level');
      if (!option) throw new AgySessionSettingsError('thought_level', 'missing-control');
      if (!['low', 'medium', 'high'].includes(requested.effort)) throw new AgySessionSettingsError('thought_level', 'invalid-effort');
      state = await configure(option.id, requested.effort);
      if (selection(state, 'thought_level')?.currentValue !== requested.effort
        || model !== undefined && selection(state, 'model')?.currentValue !== model) throw new AgySessionSettingsError('thought_level', 'confirmation-mismatch');
    } catch (error) { throw agyNativeSettingsError('thought_level', error); }
  }
  if (requested.mode !== undefined) {
    try {
      const option = selection(state, 'mode');
      if (!option) throw new AgySessionSettingsError('mode', 'missing-control');
      state = await configure(option.id, requested.mode);
      if (selection(state, 'mode')?.currentValue !== requested.mode) throw new AgySessionSettingsError('mode', 'confirmation-mismatch');
    } catch (error) { throw agyNativeSettingsError('mode', error); }
  }
  return selection(state, 'model')?.currentValue;
}

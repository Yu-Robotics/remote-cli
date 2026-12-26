import { agyNativeSettingsError, agySettingsDiagnostic } from './AgySessionSettings';
import { AgyHookOwnershipError } from '../../scheduling/agy/AgyHookOwnership';
import { transcriptLimitMessage } from '../../scheduling/agy/transcript';
export type AgyAcpStartupStage = 'startup' | 'native-helper' | 'hooks' | 'process'
  | 'initialize' | 'session-create' | 'session-load' | 'session-settings' | 'session-save' | 'host-admission' | 'cleanup';

const startupMessages = new WeakMap<object, string>();
const STAGES = ['startup', 'native-helper', 'hooks', 'process', 'initialize', 'session-create', 'session-load',
  'session-settings', 'session-save', 'host-admission', 'cleanup'];
function field(value: unknown, key: string): unknown {
  try { return value && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined; }
  catch { return undefined; }
}

/** Only fixed categories and known codes may leave a native startup failure. */
export function describeAgyAcpFailure(error: unknown, stage: AgyAcpStartupStage = 'startup'): string {
  const wrapped = error && typeof error === 'object' ? startupMessages.get(error) : undefined;
  if (wrapped) return wrapped;
  const settings = agySettingsDiagnostic(error, true);
  if (settings) return settings;
  if (!STAGES.some(value => value === stage)) stage = 'startup';
  if (stage === 'session-settings') return agySettingsDiagnostic(agyNativeSettingsError('setting', error), true)!;
  const native = field(error, 'rpcMessage');
  const raw = field(error, 'message');
  const message = typeof native === 'string' ? native.slice(0, 4096) : typeof raw === 'string' ? raw.slice(0, 4096) : '';
  const code = field(error, 'code');
  const rpc = typeof code === 'number' ? String(code) : /ACP error (-\d+):/.exec(message)?.[1];
  let reason = 'initialization-failed';
  if (/authentication required|not logged in|authentication failed/i.test(message)) reason = 'authentication-required';
  else if (/flags provided but not defined|unknown flag/i.test(message)) reason = 'unsupported-argument';
  else if (/unknown model|unknown config option|thinking level|selection could not be confirmed|setting.*(?:unavailable|unsupported|confirm|mismatch)/i.test(message)) reason = 'unsupported-setting';
  else if (/timed out|timeout/i.test(message)) reason = 'timeout';
  else if (/native.*(?:support|helper).*unavailable|helper.*unavailable/i.test(message)) reason = 'native-helper-unavailable';
  else if (code === 'ENOENT') reason = 'process-not-found';
  else if (code === 'EACCES' || code === 'EPERM') reason = 'permission-denied';
  else if (/ACP process exited/i.test(message)) reason = 'process-exited';
  const details = [`stage=${stage}`, `reason=${reason}`];
  if (rpc && ['-32700', '-32600', '-32601', '-32602', '-32603', '-32000'].includes(rpc)) details.push(`rpc=${rpc}`);
  if (['ENOENT', 'EACCES', 'EPERM', 'EADDRINUSE'].includes(typeof code === 'string' ? code : '')) details.push(`system=${code}`);
  return `AGY ACP startup failed (${details.join(', ')}).`;
}

function ownershipMessage(error: unknown): string | undefined {
  try {
    if (!(error instanceof AgyHookOwnershipError)) return;
    const category = field(error, 'category');
    if (category === 'active' || category === 'unknown' || category === 'changed' || category === 'unavailable') {
      return new AgyHookOwnershipError(category).message;
    }
  } catch { /* Unknown objects must never supply diagnostic text. */ }
}

/** Do not retain a raw cause: callers may print the entire Error object. */
export class AgyAcpStartupError extends Error {
  constructor(stage: AgyAcpStartupStage, error: unknown, cleanup?: unknown) {
    const primary = describeAgyAcpFailure(error, stage);
    let guidance = '';
    if (primary.startsWith('AGY ACP startup failed (stage=session-load, reason=timeout')) {
      if (stage === 'session-load') {
        guidance = field(error, 'message') === 'ACP session/load timed out after 60000ms'
          ? 'The CLI waited 60 seconds for the saved conversation.'
          : 'The saved conversation timed out during loading.';
        guidance += ' No prompt was sent. Retry in the same thread.';
      }
    } else if (primary.startsWith('AGY ACP startup failed (stage=session-create, reason=timeout')) {
      if (stage === 'session-create') {
        guidance = field(error, 'message') === 'ACP session/new timed out after 60000ms'
          ? 'The CLI waited 60 seconds for a new conversation.'
          : 'Creating the conversation timed out.';
        guidance += ' No prompt was sent. The CLI did not repeat the creation request.';
      }
    } else if (!primary.startsWith('AGY ACP startup failed (stage=session-settings,')) {
      guidance = 'Verify AGY 1.5.10 or newer and the remote-cli native helper for your platform. No legacy transport fallback is available.';
    }
    super(transcriptLimitMessage(error) ?? ownershipMessage(error) ?? (primary
      + (guidance ? ` ${guidance}` : '')
      + (cleanup === undefined ? '' : ` ${describeAgyAcpFailure(cleanup, 'cleanup')}`)));
    this.name = 'AgyAcpStartupError';
    startupMessages.set(this, this.message);
  }
}

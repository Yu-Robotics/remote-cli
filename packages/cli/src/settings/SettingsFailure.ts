import { canonicalAgySettingsFailure } from '../executor/agy/AgySessionSettings';
import type { SettingsBackend } from '../types/Settings';

/**
 * Privacy-safe failure reasons for native settings changes.
 *
 * Backend exceptions can contain paths, session identifiers or provider output, so raw text
 * is never forwarded. Only exact, static messages owned by the backend sources are recognized,
 * and each is mapped to a fixed reason. Anything else collapses to a generic per-backend text.
 * `source` names the file that owns the message so a drift test can keep both sides in sync.
 */
interface FailureRule { source: string; message: string; reason: string }

const AGY_EXECUTOR = 'src/executor/AgyExecutor.ts';
const AGY_RUNTIME = 'src/executor/agy/AgyAcpRuntime.ts';

export const AGY_FAILURE_RULES: readonly FailureRule[] = [
  { source: AGY_EXECUTOR, message: 'The original AGY native model default was not recorded. Select an explicit model; the saved preference was not changed.',
    reason: 'The original AGY native model default was not recorded. Select an explicit model; the saved preference was not changed.' },
  { source: AGY_EXECUTOR, message: 'AGY model preference may already be saved, but the conversation changed during persistence. Reopen settings to inspect the saved preference; native confirmation is still pending.',
    reason: 'AGY model preference may already be saved, but the conversation changed during persistence. Reopen settings to inspect the saved preference; native confirmation is still pending.' },
  { source: AGY_RUNTIME, message: 'AGY settings require idle chat without retained native schedules or uncertain work.',
    reason: 'AGY settings need an idle chat with no retained native schedules or uncertain work. Wait for it to finish or inspect /schedule list, then retry.' },
  { source: AGY_EXECUTOR, message: 'AGY native notifications remain owned and unconfirmed. Settings and transport changes are unavailable; inspect /schedule list.',
    reason: 'AGY native notifications remain owned and unconfirmed, so settings are unavailable. Inspect /schedule list.' },
  { source: AGY_EXECUTOR, message: 'The requested model is unavailable in the current AGY model catalog.',
    reason: 'The requested model is unavailable in the current AGY model catalog.' },
  { source: AGY_EXECUTOR, message: 'AGY is busy or destroyed.',
    reason: 'AGY is busy or restarting. Retry when it is idle.' },
  { source: AGY_EXECUTOR, message: 'Send a normal message in this AGY thread to resume the saved conversation before changing settings, then retry.',
    reason: 'Send a normal message in this AGY thread to resume the saved conversation before changing settings, then retry.' },
  { source: AGY_RUNTIME, message: 'AGY native setting default is unavailable.',
    reason: 'AGY reports no native default to restore for this setting. Choose an explicit value instead.' },
  { source: AGY_EXECUTOR, message: 'Supported AGY efforts: auto, low, medium, high.',
    reason: 'Supported AGY efforts: auto, low, medium, high.' },
  { source: AGY_EXECUTOR, message: 'AGY checkpoint transition is unconfirmed. Retry after it finishes. If it stays blocked, ask the device operator to inspect the checkpoint.',
    reason: 'AGY checkpoint transition is unconfirmed. Retry after it finishes. If it stays blocked, ask the device operator to inspect the checkpoint.' },
];

/** Ownership failures append a fixed review hint; recognize the stable prefix only. */
const AGY_OWNERSHIP_PREFIX = 'AGY allocation ownership is unconfirmed.';
const AGY_OWNERSHIP_REASON = 'AGY ownership of this thread is unconfirmed. Keep the thread and ask the device operator to inspect AGY ownership.';

const GENERIC = 'The setting was not confirmed as applied. Check backend state and refresh before retrying.';
const AGY_GENERIC = 'AGY did not confirm the setting, so its outcome is unknown. Refresh the card and check AGY state before retrying.';

const CONTROL_FAILURES = new Set([
  'Native settings may have partially changed. Execution is blocked; use explicit context recovery. No preference was saved.',
  'The requested model and saved preferences could not be confirmed. No preference was saved.',
  'The saved effort is incompatible with this model. Reset /effort auto first.',
  'This saved conversation cannot change native settings offline. If its configured model prevents resume, use a separate thread or explicit context recovery; the saved history was not replaced.',
  'Preference replacement was admitted; its durable outcome or host retirement is uncertain. Reopen settings before continuing.',
  'Settings changed or expired before preference persistence.',
  'The requested model is absent from the known catalog. Refresh settings.',
]);

/** Map a backend failure to a fixed, bounded reason, or undefined when it is not recognized. */
export function knownSettingsFailure(backend: SettingsBackend, message: unknown): string | undefined {
  if (typeof message === 'string' && CONTROL_FAILURES.has(message)) return message;
  if (backend !== 'agy' || typeof message !== 'string') return undefined;
  const diagnostic = canonicalAgySettingsFailure(message);
  if (diagnostic) return diagnostic;
  if (message.startsWith(AGY_OWNERSHIP_PREFIX)) return AGY_OWNERSHIP_REASON;
  return AGY_FAILURE_RULES.find(rule => rule.message === message)?.reason;
}

/** Reason shown for a failed or unconfirmed native mutation. Never echoes unrecognized text. */
export function settingsFailureReason(backend: SettingsBackend, message: unknown): string {
  return knownSettingsFailure(backend, message) ?? (backend === 'agy' ? AGY_GENERIC : GENERIC);
}

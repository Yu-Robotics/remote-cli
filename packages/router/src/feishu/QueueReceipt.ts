import type { ThreadSummary } from '../types';
import { escapeCardSource } from '../utils/CardSource';
import { backendLabel } from './ThreadButtonLayout';

export type QueueAction = 'confirm' | 'steer' | 'cancel';
export interface QueueResult {
  success: boolean;
  queueReceipt?: unknown;
}

interface Display {
  title: string;
  color: 'blue' | 'green' | 'grey' | 'orange' | 'red';
  hint?: string;
}

/** Display names are optional. Never substitute routing IDs for missing labels. */
export function queueLabel(name: unknown, id?: string): string | undefined {
  if (typeof name !== 'string' || name.length > 256) return;
  const plain = name.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, ' ').trim();
  if (plain === id || (id && plain.endsWith('(' + id + ')')) || plain.startsWith('Device ID: ')
    || /[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/i.test(plain) || /[\\/]/.test(plain)) return;
  const chars = Array.from(plain);
  return chars.length > 32 ? chars.slice(0, 31).join('') + '…' : plain || undefined;
}

function describe(action: QueueAction | 'started', backend?: string, result?: QueueResult): Display {
  if (action === 'started') return { title: 'Task started', color: 'blue', hint: 'Follow progress on the new execution card.' };
  if (!result) {
    const title = { confirm: 'Adding to queue…', steer: 'Sending update…', cancel: 'Cancelling…' }[action];
    return { title, color: 'blue' };
  }
  // Only the bound action selects the presentation. Never render CLI output or errors here.
  const receipt = result.queueReceipt as { status?: unknown; position?: unknown; paused?: unknown } | undefined;
  const status = receipt?.status;
  const legacy = receipt === undefined;
  if (action === 'steer') {
    if (result.success && (legacy || status === 'accepted' || status === 'submitted')) {
      if ((backend === 'codex' && status !== 'submitted') || (!backend && status === 'accepted')) {
        return { title: 'Update accepted', color: 'green' };
      }
      return { title: 'Update sent', color: 'blue', hint: 'May take effect after the current reply.' };
    }
    if (!result.success && (status === 'unavailable' || status === 'invalid')) {
      const reason = status === 'invalid' ? 'This card is no longer valid.' : 'This turn is unavailable.';
      return { title: 'Update not sent', color: 'red', hint: reason + ' Nothing was queued.' };
    }
    return { title: 'Delivery unconfirmed', color: 'orange', hint: 'Check the original task before resending.' };
  }
  if (action === 'cancel' && result.success && (legacy || status === 'cancelled')) {
    return { title: 'Cancelled', color: 'grey', hint: 'This message was not queued.' };
  }
  if (action === 'confirm' && result.success && (legacy || status === 'queued')) {
    const n = receipt?.position;
    const position = typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? ' · Position ' + n : '';
    if (receipt?.paused === true) {
      return { title: 'Queued' + position, color: 'orange', hint: 'Queue paused. Use /queue continue to resume.' };
    }
    return { title: 'Queued' + position, color: 'green',
      hint: !position || receipt?.paused !== false ? 'Use /queue to check the queue status.' : undefined };
  }
  if (!result.success && action === 'confirm' && status === 'full') {
    return { title: 'Queue full', color: 'red', hint: 'This message was not queued.' };
  }
  if (!result.success && status === 'invalid') {
    return { title: 'Confirmation unavailable', color: 'grey', hint: 'Use /queue to check the queue status.' };
  }
  if (result.success) return { title: 'Queue status unconfirmed', color: 'orange', hint: 'Check /queue before resending.' };
  return { title: action === 'confirm' ? 'Queue request failed' : 'Cancellation failed',
    color: 'red', hint: 'Use /queue to check the queue status.' };
}

/** One approval-style header and a compact source line, with the same wording for text fallback. */
export function queueReceiptCard(action: QueueAction | 'started',
  source: { backend?: string; threadName?: string; deviceName?: string }, result?: QueueResult) {
  const { title, color, hint } = describe(action, source.backend, result);
  const backend = source.backend === 'claude' ? 'Claude Code'
    : source.backend && backendLabel(source.backend as NonNullable<ThreadSummary['backend']>);
  const label = [backend, source.threadName, source.deviceName].filter(Boolean).join(' · ');
  const detail = [hint, label].filter(Boolean).join('\n') || (action === 'steer' ? 'Current turn' : 'Thread queue');
  const card = {
    schema: '2.0',
    header: { template: color, title: { tag: 'plain_text', content: title } },
    body: { elements: [{ tag: 'markdown', text_size: 'notation', content: escapeCardSource(detail) }] },
  };
  return { card, text: title + '\n' + detail };
}

/** The state belongs to one reply. Thread selection and later turns cannot change it. */
const states = {
  running: ['Running', 'blue'],
  waiting: ['Awaiting confirmation', 'orange'],
  completed: ['Completed', 'green'],
  failed: ['Failed', 'red'],
  notSent: ['Not sent', 'red'],
  stopped: ['Stopped', 'grey'],
  skipped: ['Skipped', 'grey'],
  disconnected: ['Disconnected', 'grey'],
  interrupted: ['Interrupted', 'grey'],
} as const;

export type ExecutionStatus = keyof typeof states;
export type ExecutionHeader = ReturnType<typeof executionHeader>;

// Reserve one plain_text node and room for the longest JSON-encoded title on every page.
// A constant budget keeps page boundaries stable across state and part-number changes.
export const EXECUTION_HEADER_BYTES = 384;

function threadTitle(name?: string): string {
  if (typeof name !== 'string' || name === 'Resolving thread...') return 'Thread';
  const label = name.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!label || /[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/i.test(label)) return 'Thread';
  const title = label === 'default' ? 'Default thread' : label.replace(/^thread-(\d+)$/i, 'Thread $1');
  const characters = Array.from(title);
  return characters.length <= 40 ? title : characters.slice(0, 39).join('') + '…';
}

/** The scheduled result placeholder identifies its source without claiming a live turn. */
export function scheduledResultHeader(threadName?: string) {
  return { template: 'purple', title: { tag: 'plain_text', content: `⏰ ${threadTitle(threadName)} · Scheduled` } };
}

/** Only a former page has a part number. Its title never depends on the eventual page count. */
export function executionHeader(threadName: string | undefined, status: ExecutionStatus, part?: number, scheduled = false) {
  if (scheduled && part === undefined && (status === 'completed' || status === 'running')) return scheduledResultHeader(threadName);
  const [label, template] = part === undefined ? states[status] : [`Part ${part}`, 'grey'];
  const prefix = scheduled ? '⏰ ' : '';
  return { template, title: { tag: 'plain_text', content: `${prefix}${threadTitle(threadName)} · ${label}` } };
}

import { MAX_THREADS } from '../types';
import { orderThreadsForDisplay } from './ThreadButtonLayout';

export interface ActiveThread {
  id: string;
  name: string;
  status: 'running' | 'waiting';
}

/** Activity is not an authoritative catalog. Missing entries only mean inactive. */
export function parseThreadActivity(value: unknown): ActiveThread[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_THREADS) return;
  const active: ActiveThread[] = [];
  const ids = new Set<string>(), names = new Set<string>();
  for (const item of value) {
    if (!item || typeof item.id !== 'string' || !item.id || item.id.length > 200 || ids.has(item.id)
      || typeof item.name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,29}$/.test(item.name) || names.has(item.name)
      || (item.status !== 'running' && item.status !== 'waiting')) return;
    ids.add(item.id); names.add(item.name);
    active.push({ id: item.id, name: item.name, status: item.status });
  }
  return orderThreadsForDisplay(active);
}

function group(label: string, threads: ActiveThread[]): string {
  if (!threads.length) return '';
  let names = '';
  for (const [index, thread] of threads.entries()) {
    const name = thread.name.replace(/^thread-(\d+)$/, '#$1');
    const next = names ? `${names}, ${name}` : name;
    if (names && next.length > 24) return `${label} ${names} +${threads.length - index}`;
    names = next;
  }
  return `${label} ${names}`;
}

export function threadActivityRow(active: ActiveThread[], observedAt: number) {
  if (!active.length) return;
  const text = [
    group('Running', active.filter(t => t.status === 'running')),
    group('Waiting', active.filter(t => t.status === 'waiting')),
    `As of ${new Date(observedAt).toISOString().slice(11, 16)} UTC`,
  ].filter(Boolean).join(' · ');
  return { tag: 'markdown', text_size: 'notation', content: `<font color='grey'>${text}</font>` };
}

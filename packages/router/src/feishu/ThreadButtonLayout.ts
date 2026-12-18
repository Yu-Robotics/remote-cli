import { MAX_THREADS, type ThreadSummary } from '../types';

export const THREAD_BUTTONS_PER_ROW = 3;
/** The manager detail page remains independently paginated. */
export const THREADS_PER_PAGE = 10;

/** Pack whole Card 2.0 rows without inspecting or changing callback authority. */
export function buttonRows(buttons: any[]): any[] {
  const rows: any[] = [];
  for (let index = 0; index < buttons.length; index += THREAD_BUTTONS_PER_ROW) {
    rows.push({ tag: 'column_set', flex_mode: 'stretch', columns: buttons.slice(index, index + THREAD_BUTTONS_PER_ROW)
      .map(button => ({ tag: 'column', width: 'auto', elements: [button] })) });
  }
  return rows;
}

/** Preserve content boundaries while packing consecutive navigation controls. */
export function packButtonRuns(elements: any[]): any[] {
  const result: any[] = [], pending: any[] = [];
  const flush = () => { result.push(...buttonRows(pending)); pending.length = 0; };
  for (const element of elements) {
    if (element.tag === 'button') pending.push(element);
    else { flush(); result.push(element); }
  }
  flush(); return result;
}

export function backendLabel(backend: NonNullable<ThreadSummary['backend']>): string {
  switch (backend) {
    case 'claude': return 'Claude';
    case 'agy': return 'AGY';
    case 'codex': return 'Codex';
    case 'opencode': return 'OpenCode';
    case 'kimi': return 'Kimi';
    case 'zcode': return 'ZCode';
    case 'pi': return 'Pi';
    case 'dsh': return 'DSH';
  }
}

export function threadButtonLabel(thread: ThreadSummary, active: boolean): string {
  const details = [thread.workspaceName, thread.backend ? backendLabel(thread.backend) : undefined].filter(Boolean);
  const name = /^thread-(\d+)$/.exec(thread.name)?.[1] ?? thread.name;
  return `${active ? '✓ ' : ''}${name}${details.length ? ` · ${details.join(' · ')}` : ''}`;
}

/** Sort numbered slots without moving default or user-named threads. */
export function orderThreadsForDisplay<T extends Pick<ThreadSummary, 'name'>>(threads: T[]): T[] {
  const numbered = threads.filter(thread => /^thread-\d+$/.test(thread.name))
    .sort((a, b) => Number(a.name.slice(7)) - Number(b.name.slice(7)));
  let index = 0;
  return threads.map(thread => /^thread-\d+$/.test(thread.name) ? numbered[index++] : thread);
}

export function threadsForQuickSwitch(threads: ThreadSummary[]): ThreadSummary[] {
  return orderThreadsForDisplay(threads).slice(0, MAX_THREADS);
}

export function newThreadPresentation(count: number, offline = false, stale = false) {
  const atLimit = !stale && count >= MAX_THREADS;
  return { label: atLimit ? '+ New (max)' : '+ New', disabled: offline || atLimit };
}

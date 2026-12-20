import { countCardTables } from '../src/utils/CardTables';
import { describe, expect, it } from 'vitest';
import { isScheduledResult, prepareScheduledResult, scheduledResultIntro, scheduledResultOutput } from '../src/utils/ScheduledResultCard';
import { plainTextCard } from '../src/utils/CardTables';

const text = (elements: any[]): string => elements.map(e => e.content ?? text(e.elements ?? [])).join('');

describe('scheduled result presentation', () => {
  it('identifies the Router heading independently of prompt text and result content', () => {
    const intro = scheduledResultIntro('codex', 'Preview');
    expect(isScheduledResult([{ tag: 'markdown', content: '**Scheduled task result**' }])).toBe(false);
    expect(isScheduledResult(intro.slice(1))).toBe(false);
    expect(isScheduledResult(prepareScheduledResult([...intro, { tag: 'markdown', content: 'Result' }]))).toBe(true);
  });

  it('retains the original device in a result heading without giving it selection controls', () => {
    const intro = scheduledResultIntro('codex', 'Synthetic task', {
      openId: 'owner-a', deviceId: 'device-a', deviceLabel: () => 'Desk <A>',
    });
    const result = prepareScheduledResult([...intro, { tag: 'markdown', content: 'Actual result' }]);
    expect(result[0].content).toContain('Device: Desk &lt;A&gt;');
    expect(result[0].element_id).toBe('scheduled_result_heading');
    expect(JSON.stringify(result)).not.toContain('switch_thread');
  });
  it('puts the complete result before a collapsed, explicitly labelled task preview', () => {
    const preview = 'Synthetic task '.repeat(16);
    const result = prepareScheduledResult([...scheduledResultIntro('codex', preview), { tag: 'markdown', content: 'Actual result' }]);
    expect(result[0].content).toBe('**Scheduled task result**');
    expect(result[2].content).toBe('Actual result');
    expect(result.at(-1)).toMatchObject({ tag: 'collapsible_panel', expanded: false, header: { title: { content: 'Task details · preview' } } });
    expect(text(result)).toContain(preview);
    expect(text(result)).not.toContain('Completed');
    expect(text(result)).not.toContain('Working directory');
  });

  it.each(['<details>\n<summary>Evidence</summary>\n', '<details><summary>Evidence</summary>\n'])('converts complete disclosures without changing their body (%s)', opening => {
    const body = 'First line\n\n**Exact body**\nLast line  \n';
    const result = scheduledResultOutput(`Before\n${opening}${body}</details>\nAfter`);
    expect(result[0].content).toBe('Before\n');
    expect(result[1]).toMatchObject({ tag: 'collapsible_panel', expanded: false, header: { title: { tag: 'plain_text', content: 'Evidence' } } });
    expect(text(result[1].elements)).toBe(body);
    expect(result[2].content).toBe('After');
    expect(JSON.stringify(plainTextCard(result))).toContain('Exact body');
  });

  it.each([
    '<details><summary>Incomplete</summary>\nBody',
    '<details>\nNo summary\n</details>',
    '<details open>\n<summary>Title</summary>\nBody\n</details>',
    '<details><summary><b>Title</b></summary>\nBody\n</details>',
    '<details>\n<summary>Outer</summary>\n<details>\n<summary>Inner</summary>\nBody\n</details>\n</details>',
    '```html\n<details>\n<summary>Example</summary>\nBody\n</details>\n```',
    '~~~html\n<details>\n<summary>Example</summary>\nBody\n</details>\n~~~',
    '    <details>\n    <summary>Example</summary>\n    Body\n    </details>',
    '<raw>\n<details>\n<summary>Example</summary>\nBody\n</details>\n</raw>',
    '- ```html\n  <details>\n  <summary>Example</summary>\n  Body\n  </details>\n  ```',
    'Inline `<details><summary>Example</summary>` stays literal.',
  ])('preserves unsupported or literal markup exactly', source => {
    const result = scheduledResultOutput(source);
    expect(result.every(e => e.tag === 'markdown')).toBe(true);
    expect(text(result)).toBe(source);
  });

  it('ignores fenced closing tags inside a valid disclosure and never nests panels', () => {
    const body = '```html\n</details>\n```\n';
    const result = scheduledResultOutput(`<details>\n<summary>Example</summary>\n${body}</details>`);
    expect(result).toHaveLength(1);
    expect(text(result[0].elements)).toBe(body);
  });

  it('bounds large panels without losing Unicode or any body text', () => {
    const body = 'Exact 🙂 body\n'.repeat(2500);
    const result = scheduledResultOutput(`<details>\n<summary>Evidence</summary>\n${body}</details>`);
    expect(result.length).toBeGreaterThan(1);
    expect(text(result)).toBe(body);
    expect(result.every(e => e.elements.length === 1 && e.elements[0].content.length <= 8000)).toBe(true);
  });

  it.each(['\n', '\r\n', '\r'])('restores native pipe tables without label/value groups or heading transformations (%j)', newline => {
    const table = ['| Field | Result |', '| --- | --- |', '| Metric | **Full value** |', '| Link | https://example.com/report |'].join(newline);
    const source = ['Status: ## ambiguous inline hashes', '## Original heading', table, 'Tail'].join(newline);
    const output = scheduledResultOutput(source);
    expect(output).toEqual([{ tag: 'markdown', content: source }]);
    // The existing native-table budget counts LF/CRLF rows, not lone-CR rows.
    expect(countCardTables(output)).toBe(newline === '\r' ? 0 : 1);
    expect(output.some(element => ['column_set', 'hr'].includes(element.tag))).toBe(false);
    const prepared = prepareScheduledResult([...scheduledResultIntro('codex', 'Synthetic preview'), ...output]);
    expect(prepared.filter(element => element.tag === 'hr')).toHaveLength(1); // Original intro separator only.
    expect(prepared.some(element => element.tag === 'column_set')).toBe(false);
    expect(prepared.some(element => element.content === source)).toBe(true);
    expect(prepareScheduledResult(prepared)).toEqual(prepared);
  });

  it.each([
    '| A | B |\n| --- | --- |\n| x | y | extra |\n',
    '| A | B |\n| --- | --- |\n| `a|b` | tail |\n',
    '> | A | B |\n> | --- | --- |\n> | x | y |\n',
    '- | A | B |\n  | --- | --- |\n  | x | y |\n',
    '```md\n## Example\n| A | B |\n| --- | --- |\n```',
    '<raw>\n## Literal heading\n| A | B |\n| --- | --- |\n</raw>',
  ])('retains original ambiguous, nested and literal Markdown without 311 conversions', source => {
    expect(scheduledResultOutput(source)).toEqual([{ tag: 'markdown', content: source }]);
  });

  it('preserves long table source and native disclosure bodies without label repetition', () => {
    const source = '| Field | Result |\n| --- | --- |\n| Evidence | ' + 'Synthetic \ud83d\ude80 value '.repeat(1500) + ' |\n';
    const output = scheduledResultOutput(source);
    expect(output.map(element => element.content).join('')).toBe(source);
    expect(output.every(element => element.tag === 'markdown' && element.content.length <= 8000)).toBe(true);
    const panels = scheduledResultOutput(`<details>\n<summary>Evidence</summary>\n${source}</details>`);
    expect(text(panels)).toBe(source);
    expect(panels.every(element => element.tag === 'collapsible_panel' && element.expanded === false)).toBe(true);
    expect(panels.flatMap(element => element.elements).every(element => element.tag === 'markdown')).toBe(true);
  });

  it('leaves ordinary cards untouched, including literal HTML', () => {
    const elements = [{ tag: 'markdown', content: '<details>\n<summary>Example</summary>\nBody\n</details>\n| A | B |\n| - | - |\n| x | y |' }];
    expect(prepareScheduledResult(elements)).toBe(elements);
  });
});

import { describe, expect, it } from 'vitest';
import { prepareScheduledResult, scheduledResultIntro, scheduledResultOutput } from '../src/utils/ScheduledResultCard';
import { plainTextCard } from '../src/utils/CardTables';

const text = (elements: any[]): string => elements.map(e => e.content ?? text(e.elements ?? [])).join('');

describe('scheduled result presentation', () => {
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

  it('leaves ordinary cards untouched, including literal HTML', () => {
    const elements = [{ tag: 'markdown', content: '<details>\n<summary>Example</summary>\nBody\n</details>' }];
    expect(prepareScheduledResult(elements)).toBe(elements);
  });
});

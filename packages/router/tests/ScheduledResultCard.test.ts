import MarkdownIt from 'markdown-it';
import { describe, expect, it } from 'vitest';
import { prepareScheduledResult, scheduledResultIntro, scheduledResultOutput } from '../src/utils/ScheduledResultCard';
import { countCardTables, plainTextCard } from '../src/utils/CardTables';

const text = (elements: any[]): string => elements.map(e => e.content ?? text(e.elements ?? e.columns ?? [])).join('');

const leaves = (elements: any[]): any[] => elements.flatMap(e => e.columns || e.elements ? leaves(e.columns ?? e.elements) : [e]);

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

  it.each(['\n', '\r\n', '\r'])('isolates real heading boundaries without changing source (%j)', newline => {
    const source = `Status: $1,234.56.${newline}## Review${newline}Body`;
    const rendered = scheduledResultOutput(source);
    expect(rendered.map(e => e.content)).toEqual([
      `Status: $1,234.56.${newline}`, `## Review${newline}`, 'Body',
    ]);
    expect(text(rendered)).toBe(source);
    // An arbitrary stream boundary must not require a separator heuristic.
    for (let split = 1; split < source.length; split++) {
      const accumulated = source.slice(0, split) + source.slice(split);
      expect(scheduledResultOutput(accumulated)).toEqual(rendered);
    }
  });

  it('isolates a heading at the old 8000-unit chunk boundary and preserves adjacent code examples', () => {
    const prefix = 'x'.repeat(7998) + '\n';
    const example = '\n```md\n## Literal example\n| A | B |\n| - | - |\n```\n';
    const source = prefix + '## Real heading\n' + example;
    const output = scheduledResultOutput(source);
    expect(output.map(e => e.content)).toEqual([prefix, '## Real heading\n', example]);
    expect(text(output)).toBe(source);
  });

  it.each([
    'Status: ## ambiguous inline text; $1,234.56; https://example.com/a##b',
    'Example `## literal` and \`# code\`.',
    '```md\n## Heading example\n| A | B |\n| - | - |\n| x | y |\n```',
    '    ## Indented example\n    | A | B |\n    | - | - |',
    '<raw>\nStatus\n\n## Literal heading\n| A | B |\n| - | - |\n</raw>',
    '- ```md\n  ## Nested example\n  | A | B |\n  | - | - |\n  ```',
  ])('does not rewrite literal or ambiguous headings and tables', source => {
    expect(text(scheduledResultOutput(source))).toBe(source);
    expect(scheduledResultOutput(source)).toHaveLength(1);
  });

  it('renders two-column items with their header association and inline formatting', () => {
    const source = '| Item | Result |\n| --- | --- |\n| **Build** | Passed **all checks**<br>Cost $1,234.56 |\n'
      + '| Link | [Report](https://example.com/report?a=1&b=2) |\n'
      + '| Code | `a\\|b` and escaped x\\|y |\n';
    const output = scheduledResultOutput(source);
    expect(leaves(output)).toEqual([
      { tag: 'markdown', content: '#### Item → Result\n' },
      { tag: 'markdown', content: '##### **Build**\n' },
      { tag: 'markdown', content: 'Passed **all checks**<br>Cost $1,234.56' },
      { tag: 'hr' },
      { tag: 'markdown', content: '##### Link\n' },
      { tag: 'markdown', content: '[Report](https://example.com/report?a=1&b=2)' },
      { tag: 'hr' },
      { tag: 'markdown', content: '##### Code\n' },
      { tag: 'markdown', content: '`a|b` and escaped x|y' },
    ]);
    expect(countCardTables(output)).toBe(0);
    const prepared = prepareScheduledResult([...scheduledResultIntro('codex', 'Preview'), ...output]);
    expect(prepareScheduledResult(prepared)).toEqual(prepared);
  });

  it.each(['\n', '\r\n', '\r'])('keeps positional associations for duplicate/empty headers and missing cells (%j)', newline => {
    const source = ['| Name | Name | |', '| --- | --- | --- |', '| one | two | three |', '| four |'].join(newline);
    const contents = leaves(scheduledResultOutput(source)).filter(e => e.tag === 'markdown').map(e => e.content);
    expect(contents).toEqual([
      '##### Row 1 · Name (column 1)\n', 'one', '##### Row 1 · Name (column 2)\n', 'two',
      '##### Row 1 · Column 3\n', 'three', '##### Row 2 · Name (column 1)\n', 'four',
      '##### Row 2 · Name (column 2)\n', '', '##### Row 2 · Column 3\n', '',
    ]);
  });

  it('bounds long values with repeated labels and preserves all text without repeating table syntax', () => {
    const value = 'Long 🙂 & <value> '.repeat(1500);
    const source = `| Item | Result |\n| --- | --- |\n| Evidence | ${value.trimEnd()} |\n`;
    const output = leaves(scheduledResultOutput(source));
    const raw = output.filter(e => e.content?.startsWith('<raw>'));
    const decode = (content: string) => content.slice(5, -6).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    expect(raw.map(e => decode(e.content)).join('')).toBe(value.trimEnd());
    for (let i = 0; i < output.length; i++) if (output[i].content?.startsWith('<raw>')) {
      expect(output[i - 1].content).toMatch(/^##### Evidence(?: \(continued\))?\n$/);
    }
    expect(output.every(e => !e.content || e.content.length <= 8000)).toBe(true);
    expect(countCardTables(output)).toBe(0);
    const panels = scheduledResultOutput(`<details>\r<summary>Evidence</summary>\r${source}</details>`);
    const values = leaves(panels).filter(e => e.content?.startsWith('<raw>'));
    expect(values.map(e => decode(e.content)).join('')).toBe(value.trimEnd());
  });

  it('does not reinterpret block-like cell text or raw inline values on a repeated preparation', () => {
    const source = '| Item | Result |\n| --- | --- |\n| Separator | --- |\n| Heading | # literal |\n| Raw | <raw>safe</raw> |\n';
    const result = prepareScheduledResult([...scheduledResultIntro('codex', 'Preview'), { tag: 'markdown', content: source }]);
    expect(text(result)).toContain('\\---');
    expect(text(result)).toContain('\\# literal');
    expect(text(result)).toContain('<raw>safe</raw>');
    expect(countCardTables(result)).toBe(0);
    expect(prepareScheduledResult(result)).toEqual(result);
  });

  it.each(['#', '>', '-', '```example', '~~~', '[ref]: https://example.com'])('keeps block-like inline cell content visible (%s)', value => {
    const output = leaves(scheduledResultOutput(`| Item | Result |\n| - | - |\n| Check | ${value} |`));
    expect(output.at(-1).content).toBe(`\\${value}`);
  });

  it.each(['1. First', '2) Second', '1.', '```a ` b```', '````a ``` b````'])('preserves inline cell rendering without introducing lists or stray escapes (%s)', value => {
    const parser = new MarkdownIt({ html: true });
    const output = leaves(scheduledResultOutput(`| Item | Result |\n| - | - |\n| Check | ${value} |`));
    const rendered = parser.render(output.at(-1).content);
    expect(rendered).toBe(`<p>${parser.renderInline(value)}</p>\n`);
    expect(rendered).not.toMatch(/<(?:ol|li|pre)[ >]/);
    if (value.startsWith('```')) expect(rendered).toContain('<code>');
  });

  describe.each(['\n', '\r\n', '\r'])('raw delimiter context with line ending %j', newline => {
    const tail = '## Summary\n\n| Field | Result |\n| --- | --- |\n| Status | Long wrapping value |\n\n'
      + '<details>\n<summary>Evidence</summary>\nExact evidence\n</details>\n';
    it.each(['`', '``', '```'])('preserves disclosures inside multiline inline code (%s)', delimiter => {
      const example = ('Example ' + delimiter + 'start\n<details>\n<summary>Literal</summary>\nBody\n</details>\nEnd '
        + delimiter + '\n\n').replace(/\n/g, newline);
      const result = scheduledResultOutput(example + tail.replace(/\n/g, newline));
      expect(result[0].content).toBe(example);
      expect(result.some(e => e.content === `## Summary${newline}`)).toBe(true);
      expect(result.filter(e => e.tag === 'column_set')).toHaveLength(1);
      expect(result.filter(e => e.tag === 'collapsible_panel').map(e => e.header.title.content)).toEqual(['Evidence']);
    });
    it.each([
      'Fixed `<raw>` handling.',
      'Fixed `<raw>closed</raw>` handling.',
      'Fixed ``<raw>`literal`` handling.',
      'Fixed `multiline\n<raw> example` handling.',
      'Fixed \\<raw> handling.',
      '```html\n<raw>\n```',
      '~~~html\n<RAW>closed</RAW>\n~~~',
      '    <raw>',
      '    <raw>closed</raw>',
      '> ```html\n> <raw>\n> ```',
      '- ```html\n  <raw>\n  ```',
    ])('does not let a code or escaped raw example disable subsequent blocks (%s)', prefix => {
      const example = (prefix + '\n\n').replace(/\n/g, newline);
      const result = scheduledResultOutput(example + tail.replace(/\n/g, newline));
      expect(result[0].content).toBe(example);
      expect(result.some(e => e.content === `## Summary${newline}`)).toBe(true);
      expect(result.some(e => e.tag === 'column_set')).toBe(true);
      expect(text(result)).toContain('Long wrapping value');
      expect(result.find(e => e.tag === 'collapsible_panel')?.header.title.content).toBe('Evidence');
      expect(countCardTables(result)).toBe(0);
    });
    it.each(['<raw>', '<RAW>', '`<raw>``', '\\`<raw>'])('protects actual raw starts, including unmatched or escaped backticks (%s)', opening => {
      const source = (opening + '\n\n' + tail).replace(/\n/g, newline);
      const result = scheduledResultOutput(source);
      expect(result).toEqual([{ tag: 'markdown', content: source }]);
    });
    it('resumes after an actual raw closing tag while preserving its body', () => {
      const literal = ('<raw>\n\n' + tail + '</raw>\n\n').replace(/\n/g, newline);
      const result = scheduledResultOutput(literal + tail.replace(/\n/g, newline));
      expect(result[0].content).toBe(literal);
      expect(result.filter(e => e.tag === 'collapsible_panel')).toHaveLength(1);
      expect(result.filter(e => e.tag === 'column_set')).toHaveLength(1);
    });
    it('keeps an unclosed fence literal through EOF rather than inventing later blocks', () => {
      const source = ('```html\n<raw>\n\n' + tail).replace(/\n/g, newline);
      expect(scheduledResultOutput(source)).toEqual([{ tag: 'markdown', content: source }]);
    });
  });

  it('matches the locked table parser for odd and even backslash runs before pipes', () => {
    const parser = new MarkdownIt();
    for (let count = 0; count <= 8; count++) {
      const source = `| Field | Result |\n| --- | --- |\n| left${'\\'.repeat(count)}|right | tail |\n`;
      const cells = parser.parse(source, {}).filter(token => token.type === 'inline').slice(2).map(token => token.content);
      const output = scheduledResultOutput(source);
      if (!count) {
        // The parser discards the third cell; presentation must retain the source instead.
        expect(cells).toEqual(['left', 'right']);
        expect(text(output)).toBe(`<raw>${source}</raw>`);
      } else {
        // markdown-it 14.3.2 treats every immediately backslash-prefixed pipe as escaped,
        // including even backslash runs. Do not substitute a generic parity rule.
        expect(cells[0]).toContain('|right');
        expect(cells[1]).toBe('tail');
        const group = output.find(e => e.tag === 'column_set');
        expect(group.columns[0].elements.map((e: any) => e.content)).toEqual([`##### ${cells[0]}\n`, cells[1]]);
      }
    }
  });

  it('preserves hashes in cell labels instead of treating them as closing heading markers', () => {
    const output = leaves(scheduledResultOutput('| Item | Result # |\n| --- | --- |\n| ## | value |\n'));
    expect(output.map(e => e.content)).toEqual(['#### Item → Result \\#\n', '##### \\##\n', 'value']);
  });

  it('keeps header-only and missing two-column cells visible without fabricating values', () => {
    expect(text(scheduledResultOutput('| A | B | C |\n| - | - | - |'))).toBe('##### A\n##### B\n##### C\n');
    const output = leaves(scheduledResultOutput('| Item | Result |\n| - | - |\n| name |\n| | value |'));
    expect(output.filter(e => e.tag === 'markdown').map(e => e.content)).toEqual([
      '#### Item → Result\n', '##### name\n', '', '##### Row 2 · Item\n', '', '##### Row 2 · Result\n', 'value',
    ]);
  });

  it.each([
    '| A | B |\n| --- | --- |\n| x | y | extra |\n',
    '| A | B |\n| --- | --- |\n| `a|b` | tail |\n',
    '> | A | B |\n> | --- | --- |\n> | x | y |\n',
    '- | A | B |\n  | --- | --- |\n  | x | y |\n',
  ])('retains ambiguous or nested table source instead of silently losing cells', source => {
    const result = scheduledResultOutput(source);
    const restored = result.map(e => e.content.replace(/^<raw>|<\/raw>$/g, '')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')).join('');
    expect(restored).toBe(source);
    expect(countCardTables(result)).toBe(0);
  });

  it('keeps every table character in wrapped literal chunks, including oversized and extra cells', () => {
    const source = '| Field | Result |\n| --- | --- |\n| Cost | $1,234.56 |\n'
      + '| Evidence | ' + 'Long 🙂 <br> & <value> https://example.com/a '.repeat(600)
      + ' | Extra column |\n| Escaped \\| cell | `code` |\n';
    const output = scheduledResultOutput(source);
    const decode = (value: string) => value.replace(/^<raw>|<\/raw>$/g, '')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    expect(output.map(e => decode(e.content)).join('')).toBe(source);
    expect(output.every(e => e.content.startsWith('<raw>') && e.content.length <= 8000)).toBe(true);
    expect(countCardTables(output)).toBe(0);
    const prepared = prepareScheduledResult([...scheduledResultIntro('codex', 'Preview'), ...output]);
    expect(prepareScheduledResult(prepared)).toEqual(prepared);
    const panel = scheduledResultOutput(`<details>\n<summary>Evidence</summary>\n${source}</details>`);
    expect(countCardTables(panel)).toBe(0);
    expect(panel.flatMap(e => e.elements).map(e => decode(e.content)).join('')).toBe(source);
  });

  it('leaves ordinary cards untouched, including literal HTML', () => {
    const elements = [{ tag: 'markdown', content: '<details>\n<summary>Example</summary>\nBody\n</details>\n| A | B |\n| - | - |\n| x | y |' }];
    expect(prepareScheduledResult(elements)).toBe(elements);
  });
});

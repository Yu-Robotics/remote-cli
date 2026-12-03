import MarkdownIt from 'markdown-it';
import type { FeishuCardElement } from './ToolFormatter';

const markdownSyntax = new MarkdownIt({ html: true });
// Parse code even inside HTML-like disclosures, whose bodies we render separately.
const protectionSyntax = new MarkdownIt({ html: false });
const rawSyntax = new MarkdownIt({ html: true });
rawSyntax.inline.ruler.before('backticks', 'scheduled_code_span', (state, silent) => {
  if (silent || state.src[state.pos] !== '`') return false;
  const opener = /^`+/.exec(state.src.slice(state.pos, state.posMax))![0];
  let cursor = state.pos + opener.length;
  // Match complete delimiter runs, as the following native backtick rule does.
  while (cursor < state.posMax) {
    const start = state.src.indexOf('`', cursor);
    if (start < 0 || start >= state.posMax) break;
    let end = start + 1;
    while (end < state.posMax && state.src[end] === '`') end++;
    if (end - start === opener.length) {
      state.env.inlineCode.push([state.env.base + state.pos, state.env.base + end]);
      break;
    }
    cursor = end;
  }
  return false; // Observation only: Markdown still owns inline parsing.
});
rawSyntax.inline.ruler.before('html_inline', 'scheduled_raw_start', (state, silent) => {
  // Escapes, links, and matched backtick spans are consumed by earlier inline rules.
  if (!silent && /^<raw>/i.test(state.src.slice(state.pos, state.posMax))) state.env.rawStarts.push(state.env.base + state.pos);
  return false;
});

/** Find real raw regions using Markdown's code/escape rules, not a whole-text tag regex. */
function protectedRegions(text: string): { raw: [number, number][]; codeLines: Set<number> } {
  const sourceOffsets = [0], normalizedOffsets = [0];
  let removed = 0;
  for (const newline of text.matchAll(/\r\n|\r|\n/g)) {
    sourceOffsets.push(newline.index! + newline[0].length);
    removed += newline[0].length - 1;
    normalizedOffsets.push(newline.index! + newline[0].length - removed);
  }
  const normalized = text.replace(/\r\n?/g, '\n');
  const sourceLine = (position: number) => {
    let low = 0, high = normalizedOffsets.length;
    while (low + 1 < high) {
      const middle = (low + high) >>> 1;
      if (normalizedOffsets[middle] <= position) low = middle; else high = middle;
    }
    return low;
  };
  const sourcePosition = (position: number) => {
    const line = sourceLine(position);
    return sourceOffsets[line] + position - normalizedOffsets[line];
  };
  const rawStarts: number[] = [];
  const inlineCode: [number, number][] = [];
  const codeLines = new Set<number>();
  for (const token of protectionSyntax.parse(normalized, {})) {
    if (!token.map) continue;
    if (token.type === 'fence' || token.type === 'code_block') {
      for (let line = token.map[0]; line < token.map[1]; line++) codeLines.add(line);
    } else if (token.type === 'inline' || token.type === 'table_open') {
      const base = normalizedOffsets[token.map[0]];
      const end = normalizedOffsets[token.map[1]] ?? normalized.length;
      rawSyntax.inline.parse(normalized.slice(base, end), rawSyntax, { rawStarts, inlineCode, base }, []);
    }
  }
  for (const [start, end] of inlineCode) {
    for (let line = sourceLine(start); line <= sourceLine(end - 1); line++) codeLines.add(line);
  }
  const raw: [number, number][] = [];
  const close = /<\/raw>/gi;
  for (const start of [...new Set(rawStarts)].sort((a, b) => a - b)) {
    const sourceStart = sourcePosition(start);
    if (sourceStart < (raw.at(-1)?.[1] ?? 0)) continue;
    // Once inside raw text, Markdown delimiters have no meaning.
    close.lastIndex = sourceStart + 5;
    const closing = close.exec(text);
    raw.push([sourceStart, closing ? closing.index + closing[0].length : text.length]);
  }
  return { raw, codeLines };
}

const HEADING = 'scheduled_result_heading';
const TASK = 'scheduled_result_task';
const markdown = (content: string): FeishuCardElement => ({ tag: 'markdown', content });

function panel(title: string, content: string, id?: string): FeishuCardElement {
  return { tag: 'collapsible_panel', ...(id && { element_id: id }), expanded: false,
    header: { title: { tag: 'plain_text', content: title }, vertical_align: 'center',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '14px 14px' },
      icon_position: 'right', icon_expanded_angle: -180 },
    vertical_spacing: '8px', elements: [markdown(content)] };
}

/** Bound each result element without discarding text or splitting surrogate pairs. */
function pieces(text: string): string[] {
  const result: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 8000, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    result.push(text.slice(start, end)); start = end;
  }
  return result;
}

/** Bound literal fallbacks without splitting escapes, Unicode, or inline markup. */
function literalElements(source: string): FeishuCardElement[] {
  const characters = Array.from(source);
  const result: FeishuCardElement[] = [];
  for (let i = 0; i < characters.length; i += 1000) {
    const literal = characters.slice(i, i + 1000).join('')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    result.push(markdown(`<raw>${literal}</raw>`));
  }
  return result;
}

/** Match markdown-it 14.3.2's immediate-backslash rule (not parity); never discard extra cells. */
function sourceCells(line: string): string[] {
  const cells = [''];
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '|' && line[i - 1] !== '\\') cells.push('');
    else cells[cells.length - 1] += line[i];
  }
  if (!cells[0].trim()) cells.shift();
  if (cells.length && !cells[cells.length - 1].trim()) cells.pop();
  return cells;
}

/** A cell's trailing hashes are text, not an ATX heading closing marker. */
function cellHeading(label: string, level = 5): FeishuCardElement {
  const content = label.replace(/(^|[ \t])(#+)$/, '$1\\$2');
  return markdown(`${'#'.repeat(level)} ${content}\n`);
}

/** Turn a verified rectangular table into wrapping label/value groups, never native cells. */
function tableElements(source: string, nested: boolean): FeishuCardElement[] {
  const fallback = () => literalElements(source);
  if (nested) return fallback(); // Preserve container markers instead of guessing their scope.
  const tokens = markdownSyntax.parse(source, {});
  const rows: string[][] = [];
  for (const token of tokens) {
    if (token.type === 'tr_open') rows.push([]);
    if (token.type === 'inline') rows[rows.length - 1]?.push(token.content);
  }
  const lines = source.trimEnd().split(/\r\n|\r|\n/);
  const headers = rows[0];
  if (!headers?.length || rows.length !== lines.length - 1 || headers.some(cell => cell.length > 1000)) return fallback();
  // Markdown permits short rows but silently drops surplus cells. Keep those tables literal.
  for (const line of [lines[0], ...lines.slice(2)]) {
    if (sourceCells(line).length > headers.length) return fallback();
    // An unescaped pipe inside a code span is not a GFM cell boundary we can repair safely.
    for (const code of line.matchAll(/(`+)(.*?)\1/g)) {
      if (/(?<!\\)\|/.test(code[2])) return fallback();
    }
  }
  const labels = headers.map((header, column) => !header ? `Column ${column + 1}`
    : headers.filter(value => value === header).length > 1 ? `${header} (column ${column + 1})` : header);
  const result: FeishuCardElement[] = [];
  const addValue = (label: string, value: string) => {
    // Cells are inline Markdown. Escape block-only prefixes when lifting them out of a table.
    let inline = value.replace(/^(#{1,6}|>|[-+*])(?=\s|$)/, '\\$1');
    inline = inline.replace(/^(\d+)([.)])(?=\s|$)/, '$1\\$2');
    // A backtick fence's opening line cannot contain another backtick.
    if (/^(?:`{3,}[^`]*$|~{3,}|\[[^\]]+\]:)/.test(inline)) inline = `\\${inline}`;
    if (/^(?:[-*_][ \t]*){3,}$/.test(inline)) inline = `\\${inline}`;
    const elements = inline.length <= 6000 ? [markdown(inline)] : literalElements(value);
    for (const [index, element] of elements.entries()) {
      // Existing single-column groups keep each label attached to its value
      // when the card packer creates a continuation page.
      result.push({ tag: 'column_set', flex_mode: 'none', columns: [
        { tag: 'column', width: 'weighted', weight: 1,
          elements: [cellHeading(`${label}${index ? ' (continued)' : ''}`), element] },
      ] });
    }
  };
  if (headers.length === 2) result.push(cellHeading(`${labels[0]} → ${labels[1]}`, 4));
  else if (rows.length === 1) labels.forEach(label => result.push(cellHeading(label)));
  for (let row = 1; row < rows.length; row++) {
    if (row > 1) result.push({ tag: 'hr' });
    const cells = rows[row];
    if (headers.length === 2 && cells[0] && cells[0].length <= 1000) addValue(cells[0], cells[1]);
    else cells.forEach((value, column) => addValue(`Row ${row} · ${labels[column]}`, value));
  }
  return result;
}

/** Render block boundaries before size splitting; never infer headings from inline hashes. */
function resultMarkdown(text: string): FeishuCardElement[] {
  const offsets = [0];
  for (const newline of text.matchAll(/\r\n|\r|\n/g)) offsets.push(newline.index! + newline[0].length);
  const rawRanges = protectedRegions(text).raw;
  const result: FeishuCardElement[] = [];
  const append = (value: string) => result.push(...pieces(value).map(markdown));
  let cursor = 0;
  for (const token of markdownSyntax.parse(text, {})) {
    if (!token.map || !['table_open', 'heading_open'].includes(token.type)) continue;
    const start = offsets[token.map[0]] ?? text.length;
    const end = offsets[token.map[1]] ?? text.length;
    if (start < cursor || rawRanges.some(([a, b]) => start >= a && start < b)) continue;
    // Nested headings retain their list/quote container semantics.
    if (token.type === 'heading_open' && token.level !== 0) continue;
    append(text.slice(cursor, start));
    const source = text.slice(start, end);
    if (token.type === 'table_open') {
      result.push(...tableElements(source, token.level !== 0));
    } else {
      // A separate element prevents a preceding soft line break from folding the
      // heading into its paragraph. Keep the original heading syntax and text.
      append(source);
    }
    cursor = end;
  }
  append(text.slice(cursor));
  return result;
}

export function scheduledResultIntro(backend: string, preview: string): FeishuCardElement[] {
  return [{ ...markdown('**Scheduled task result**'), element_id: HEADING }, { tag: 'hr', element_id: 'scheduled_result_separator' },
    panel('Task details · preview', `Backend: ${backend}\n\n${preview}`, TASK)];
}

/** Only complete, standalone, attribute-free disclosures are interpreted. All other text is retained. */
export function scheduledResultOutput(text: string): FeishuCardElement[] {
  const lines = text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  const protection = protectedRegions(text);
  const offsets: number[] = [];
  const protectedLines: boolean[] = [];
  let offset = 0;
  for (const [index, line] of lines.entries()) {
    offsets.push(offset);
    protectedLines.push(protection.codeLines.has(index)
      || protection.raw.some(([start, end]) => offset < end && offset + line.length > start));
    offset += line.length;
  }
  const result: FeishuCardElement[] = [];
  const append = (value: string) => result.push(...resultMarkdown(value));
  let cursor = 0;
  for (let i = 0; i < lines.length; i++) {
    if (protectedLines[i] || !/^ {0,3}<details(?:\s|>)/.test(lines[i])) continue;
    let depth = 0, end = -1, nested = false;
    for (let j = i; j < lines.length; j++) {
      if (protectedLines[j]) continue;
      for (const token of lines[j].matchAll(/<\/?details\b[^>]*>/g)) {
        if (token[0].startsWith('</')) depth--; else { depth++; if (depth > 1) nested = true; }
      }
      if (depth === 0) { end = j; break; }
    }
    if (end < 0) break;
    const raw = text.slice(offsets[i], offsets[end] + lines[end].length);
    const block = /^ {0,3}<details>\s*<summary>([^<>\r\n]+)<\/summary>[ \t]*(?:\r\n|\r|\n)/.exec(raw);
    const closing = /^ {0,3}<\/details>[ \t]*(?:\r\n|\r|\n)?$/.test(lines[end]);
    if (!nested && closing && block && block[1].length <= 200 && block[1].trim()) {
      append(text.slice(cursor, offsets[i]));
      // Slice the original body, including its final newline, rather than normalizing Markdown.
      const bodyStart = block[0].length;
      const body = text.slice(offsets[i] + bodyStart, offsets[end]);
      const chunks: FeishuCardElement[][] = [[]];
      let size = 0;
      for (const element of resultMarkdown(body)) {
        const elementSize = JSON.stringify(element).length;
        if (size && (size + elementSize > 8000 || chunks[chunks.length - 1].length >= 16)) { chunks.push([]); size = 0; }
        chunks[chunks.length - 1].push(element); size += elementSize;
      }
      result.push(...chunks.map((elements, index) => ({
        ...panel(index ? `${block[1]} (continued)` : block[1], ''),
        elements: elements.length ? elements : [markdown('')],
      })));
      cursor = offsets[end] + lines[end].length;
    }
    i = end;
  }
  append(text.slice(cursor));
  return result;
}

/** Reorder presentation only; tool IDs and ordinary responses remain untouched. */
export function prepareScheduledResult(elements: FeishuCardElement[]): FeishuCardElement[] {
  if (!elements.some(element => element.element_id === HEADING)) return elements;
  const task = elements.filter(element => element.element_id === TASK);
  return [...elements.filter(element => element.element_id !== TASK).flatMap(element =>
    element.tag === 'markdown' && !element.element_id ? scheduledResultOutput(element.content) : [element]), ...task];
}

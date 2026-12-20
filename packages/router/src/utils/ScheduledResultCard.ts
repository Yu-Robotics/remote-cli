import MarkdownIt from 'markdown-it';
import type { FeishuCardElement } from './ToolFormatter';
import { deviceSourceText, type CardDeviceSource } from './CardSource';

const markdownSyntax = new MarkdownIt({ html: true });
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

export function scheduledResultIntro(backend: string, preview: string, source?: CardDeviceSource): FeishuCardElement[] {
  const attribution = source ? `\n${deviceSourceText(source.openId, source.deviceId, source.deviceLabel)}` : '';
  return [{ ...markdown(`**Scheduled task result**${attribution}`), element_id: HEADING }, { tag: 'hr', element_id: 'scheduled_result_separator' },
    panel('Task details · preview', `Backend: ${backend}\n\n${preview}`, TASK)];
}

/** Only complete, standalone, attribute-free disclosures are interpreted. All other text is retained. */
export function scheduledResultOutput(text: string): FeishuCardElement[] {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  // Reuse Markdown token ranges for list/blockquote and indented code examples.
  const codeLines = new Set<number>();
  for (const token of markdownSyntax.parse(text, {})) {
    if ((token.type === 'fence' || token.type === 'code_block') && token.map) {
      for (let line = token.map[0]; line < token.map[1]; line++) codeLines.add(line);
    }
  }
  const offsets: number[] = [];
  const protectedLines: boolean[] = [];
  let offset = 0, fence = '';
  let rawBlock = false;
  for (const line of lines) {
    offsets.push(offset); offset += line.length;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    protectedLines.push(codeLines.has(protectedLines.length) || rawBlock || /<raw>/.test(line) || !!fence || !!marker || /^(?: {4}|\t)/.test(line));
    if (/<raw>/.test(line)) rawBlock = true;
    if (/<\/raw>/.test(line)) rawBlock = false;
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = '';
    } else if (marker) fence = marker[1];
  }
  const result: FeishuCardElement[] = [];
  const append = (value: string) => result.push(...pieces(value).map(markdown));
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
    const block = /^ {0,3}<details>\s*<summary>([^<>\r\n]+)<\/summary>[ \t]*\r?\n/.exec(raw);
    const closing = /^ {0,3}<\/details>[ \t]*(?:\r?\n)?$/.test(lines[end]);
    if (!nested && closing && block && block[1].length <= 200 && block[1].trim()) {
      append(text.slice(cursor, offsets[i]));
      // Slice the original body, including its final newline, rather than normalizing Markdown.
      const bodyStart = raw.indexOf('\n', raw.indexOf('</summary>')) + 1;
      const body = text.slice(offsets[i] + bodyStart, offsets[end]);
      const chunks = pieces(body);
      result.push(...(chunks.length ? chunks : ['']).map((chunk, index) => panel(index ? `${block[1]} (continued)` : block[1], chunk)));
      cursor = offsets[end] + lines[end].length;
    }
    i = end;
  }
  append(text.slice(cursor));
  return result;
}

/** Only the Router-generated heading marks a scheduled result, regardless of its text. */
export function isScheduledResult(elements: FeishuCardElement[]): boolean {
  return elements.some(element => element.element_id === HEADING);
}

/** Reorder presentation only; tool IDs and ordinary responses remain untouched. */
export function prepareScheduledResult(elements: FeishuCardElement[]): FeishuCardElement[] {
  if (!isScheduledResult(elements)) return elements;
  const task = elements.filter(element => element.element_id === TASK);
  return [...elements.filter(element => element.element_id !== TASK).flatMap(element =>
    element.tag === 'markdown' && !element.element_id ? scheduledResultOutput(element.content) : [element]), ...task];
}

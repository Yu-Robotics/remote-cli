import { plainTextCard } from './CardTables';
import { stripRedundantDiffColors } from './DiffFormatter';
import type { FeishuCardElement as Element } from './ToolFormatter';

/** Never create another card on a timeout, a server error, or a different rejection. */
export function isCardContentRejection(error: any): boolean {
  const status = error?.response?.status ?? error?.status;
  const detail = error?.response?.data ?? error;
  return (status === undefined || status === 400) && Number(detail?.code) === 230099
    && typeof detail?.msg === 'string' && /\bErrCode:\s*200800\b/.test(detail.msg);
}

export const previousPage = () => ({ tag: 'markdown', content: '_⬅️ Continued from previous message..._\n\n' });
export const nextPage = () => ({ tag: 'markdown', content: '\n\n_➡️ Continued in next message..._' });

type Format = 'copy' | 'text';
type Cut = { after: number } | { offset: number };
interface Rule { cut?: Cut; first?: Format; second?: Format }
interface Page {
  source: number;
  part: 'first' | 'second';
  before: Element[];
  body: Element[];
  after: Element[];
}

function canCut(body: Element[], index: number): boolean {
  // Keep the worker header, body, metadata and diagnostics together.
  return index > 0 && index < body.length && !/^dw_\d+_(body|meta|details)$/.test(body[index].element_id ?? '');
}

function chooseCut(body: Element[]): Cut | undefined {
  if (body.length === 1) {
    const [element] = body;
    if (element.tag !== 'markdown' || element.element_id || typeof element.content !== 'string') return;
    const text = element.content;
    const middle = Math.floor(text.length / 2);
    const line = text.lastIndexOf('\n', middle) + 1;
    // Keep short, single-line answers intact. Never bisect a surrogate pair.
    if (!line && text.length < 1024) return;
    const offset = line > middle / 2 ? line : middle - Number(/[\uD800-\uDBFF]/.test(text[middle - 1]));
    if (offset > 0 && offset < text.length) return { offset };
    return;
  }
  const sizes = body.map(item => Buffer.byteLength(JSON.stringify(item)));
  const half = sizes.reduce((sum, bytes) => sum + bytes, 0) / 2;
  let size = 0, distance = Infinity, after = 0;
  for (let i = 1; i < body.length; i++) {
    size += sizes[i - 1];
    if (canCut(body, i) && Math.abs(size - half) < distance) {
      after = i;
      distance = Math.abs(size - half);
    }
  }
  return after ? { after } : undefined;
}

function bisect(body: Element[], cut: Cut): [Element[], Element[]] | undefined {
  if ('after' in cut) {
    if (canCut(body, cut.after)) return [body.slice(0, cut.after), body.slice(cut.after)];
    return;
  }
  const [first, ...rest] = body;
  if (first?.tag !== 'markdown' || first.element_id || typeof first.content !== 'string'
    || first.content.length <= cut.offset || /[\uD800-\uDBFF]/.test(first.content[cut.offset - 1])) return;
  return [[{ ...first, content: first.content.slice(0, cut.offset) }],
    [{ ...first, content: first.content.slice(cut.offset) }, ...rest]];
}

/** Flatten text-only panels, keeping callback-bearing components and tool ownership IDs. */
function readable(element: Element): Element {
  if (element.element_id?.startsWith('dw_')) return element;
  if (element.tag === 'collapsible_panel' && Array.isArray(element.elements)
    && element.elements.every((item: Element) => item.tag === 'markdown' && typeof item.content === 'string')) {
    const title = element.header?.title?.content?.replace(/^<font color='\w+'>•<\/font> /, '');
    const content = [title, ...element.elements.map((item: Element) => item.content)].filter(Boolean).join('\n\n');
    return plainTextCard({ tag: 'markdown', ...(element.element_id && { element_id: element.element_id }), content });
  }
  return element.tag === 'markdown' || element.tag === 'table' ? plainTextCard(element) : element;
}

/** Persist only layout choices across streaming ticks. No rendered response or SDK error is retained. */
export class CardReflowState {
  readonly rules = new Map<number, Rule>();
  isolated?: { start: number; rejected: number };
}

/** One rendering pass, discarded with the current delivery attempt. */
export class CardReflow {
  private pages: Page[] = [];

  constructor(private readonly state: CardReflowState, private readonly fits: (elements: Element[], last: boolean) => boolean) {}

  /** Input is the ordinary paginator's output, including repeated headers and navigation. */
  render(chunks: Element[][], header: Element[], tail: Element[]): Element[][] {
    this.pages = chunks.flatMap((chunk, source): Page[] => {
      const start = header.length + Number(source > 0);
      const end = source < chunks.length - 1 ? chunk.length - 1 : chunk.length - tail.length;
      const before = chunk.slice(0, start), body = chunk.slice(start, end), after = chunk.slice(end);
      const cut = this.state.rules.get(source)?.cut;
      const halves = cut && bisect(body, cut);
      if (halves && this.fits([...before, ...halves[0], nextPage()], false)
        && this.fits([...header, previousPage(), ...halves[1], ...after], source === chunks.length - 1)) {
        return [{ source, part: 'first', before, body: halves[0], after: [nextPage()] },
          { source, part: 'second', before: [...header, previousPage()], body: halves[1], after }];
      }
      return [{ source, part: 'first', before, body, after }];
    });
    return this.pages.map(({ source, part, before, body, after }, index) => {
      const format = this.state.rules.get(source)?.[part];
      const compact = format ? stripRedundantDiffColors(body) : body;
      const result = [...before, ...(format === 'text' ? compact.map(readable) : compact), ...after];
      if (format && !this.fits(result, index === this.pages.length - 1)) return [...before, ...compact, ...after];
      return result;
    });
  }

  /** Advance a rejected page at most once per step. Never downgrade a healthy sibling. */
  advance(index: number): 'split' | Format | undefined {
    const { source, part, body, before, after } = this.pages[index];
    const rule = this.state.rules.get(source) ?? {};
    this.state.rules.set(source, rule);
    if (!rule.cut && !rule.first) {
      const cut = chooseCut(body);
      const halves = cut && bisect(body, cut);
      const header = source ? before.slice(0, -1) : before;
      if (halves && this.fits([...before, ...halves[0], nextPage()], false)
        && this.fits([...header, previousPage(), ...halves[1], ...after], index === this.pages.length - 1)) {
        rule.cut = cut;
        return 'split';
      }
    }
    if (rule[part] === 'text') return;
    const compact = stripRedundantDiffColors(body);
    if (!rule[part] && compact !== body) return rule[part] = 'copy';
    const simplified = compact.map(readable);
    if (simplified.some((element, i) => element !== compact[i])
      && this.fits([...before, ...simplified, ...after], index === this.pages.length - 1)) return rule[part] = 'text';
  }

  /** Only remaining assistant text can be isolated. Never replay a backend transcript. */
  remainingAnswer(index: number): Element[] {
    const pending = this.pages.slice(index).flatMap(page => page.body);
    let start = pending.length;
    while (start && pending[start - 1].tag === 'markdown' && !pending[start - 1].element_id) start--;
    return start > 0 ? pending.slice(start) : [];
  }
}

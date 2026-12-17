import { describe, expect, it } from 'vitest';
import { CardReflow, CardReflowState, isCardContentRejection, previousPage, nextPage } from '../src/utils/CardReflow';
import { createEditPanels } from '../src/utils/DiffFormatter';
import { createToolCallElement } from '../src/utils/ToolFormatter';

const markdown = (content: string) => ({ tag: 'markdown', content });
const header = [markdown('Thread'), { tag: 'hr' }];
const tail = [{ ...markdown('Complete'), element_id: 'footer' }, { tag: 'column_set' }];
const error = { code: 230099, msg: 'ext=ErrCode: 200800; ErrMsg: Card rejected' };

describe('explicit content rejection', () => {
  it('accepts only the specific API rejection, including SDK HTTP 400 errors', () => {
    expect(isCardContentRejection(error)).toBe(true);
    expect(isCardContentRejection({ response: { status: 400, data: error } })).toBe(true);
    for (const other of [
      { ...error, code: 230031 }, { ...error, msg: 'ErrCode: 2008000' }, { ...error, msg: 'ErrCode: 11311' },
      { ...error, msg: 'ErrCode: 11310' }, { ...error, msg: 'Reference: 200800' }, new Error('timeout'), undefined,
      ...[401, 429, 500, 502].map(status => ({ response: { status, data: error } })),
    ]) expect(isCardContentRejection(other)).toBe(false);
  });

  it('bisects only the rejected continuation and remembers its boundary as it grows', () => {
    const state = new CardReflowState();
    const layout = new CardReflow(state, () => true);
    const first = [...header, markdown('Earlier'), nextPage()];
    const group = ['header', 'body', 'meta', 'details'].map(id => ({ ...markdown(id), element_id: 'dw_2_' + id }));
    const last = [...header, previousPage(), ...group, markdown('Answer'), ...tail];
    expect(layout.render([first, last], header, tail)).toEqual([first, last]);
    expect(layout.advance(1)).toBe('split');
    const pages = layout.render([first, last], header, tail);
    expect(pages).toEqual([first, [...header, previousPage(), ...group, nextPage()],
      [...header, previousPage(), markdown('Answer'), ...tail]]);
    expect(pages[2].at(-1)).toBe(tail[1]);
    const later = new CardReflow(state, () => true);
    const updated = later.render([first, [...last.slice(0, -2), markdown('More'), ...tail]], header, tail);
    expect(updated[1]).toEqual(pages[1]);
    expect(updated[2]).toContainEqual(markdown('More'));
    expect(later.remainingAnswer(1)).toEqual([markdown('Answer'), markdown('More')]);
    expect(later.remainingAnswer(2)).toEqual([]);
  });

  it('never splits inside surrogate pairs or separates the activity tail', () => {
    const layout = new CardReflow(new CardReflowState(), () => true);
    const body = markdown('🚀'.repeat(601));
    const activity = [markdown('Running')];
    const normal = [[...header, body, ...activity]];
    layout.render(normal, header, activity);
    expect(layout.advance(0)).toBe('split');
    const [left, right] = layout.render(normal, header, activity);
    expect(left[2].content + right[3].content).toBe(body.content);
    expect(left[2].content).toBe('🚀'.repeat(300));
    expect(right.at(-1)).toBe(activity[0]);
  });

  it('skips impossible splits and never repeats unchanged worker or oversized text payloads', () => {
    const format = new CardReflow(new CardReflowState(), () => false);
    format.render([[...header, markdown('Long'.repeat(500)), ...tail]], header, tail);
    expect(format.advance(0)).toBeUndefined();
    const worker = new CardReflow(new CardReflowState(), () => true);
    const group = ['header', 'body', 'meta', 'details'].map(id => ({ ...markdown(id), element_id: 'dw_2_' + id }));
    worker.render([[...header, ...group, ...tail]], header, tail);
    expect(worker.advance(0)).toBeUndefined();
  });

  it('drops only duplicate color before simplifying a tool panel and keeps its owner and controls', () => {
    const panels = createEditPanels({ file_path: 'example.ts', old_string: 'old\n', new_string: 'new\n' }, 'Edit')!;
    const tool = createToolCallElement({ name: 'Edit', elementIndex: 2, inputElements: panels });
    const normal = [[...header, tool, ...tail]];
    const layout = new CardReflow(new CardReflowState(), () => true);
    layout.render(normal, header, tail);
    expect(layout.advance(0)).toBe('copy');
    const copy = layout.render(normal, header, tail)[0];
    expect(copy[2].tag).toBe('collapsible_panel');
    expect(JSON.stringify(copy)).not.toContain('>-old</font>');
    expect(JSON.stringify(copy)).toContain('Copyable diff preview');
    expect(layout.advance(0)).toBe('text');
    const text = layout.render(normal, header, tail)[0];
    expect(text[2]).toMatchObject({ tag: 'markdown', element_id: 'tc_2' });
    expect(text[2].content).toContain('-old\n+new');
    expect(text.at(-1)).toBe(tail[1]);
    expect(layout.advance(0)).toBeUndefined();
    expect(JSON.stringify(tool)).toContain('>-old</font>');
  });
});

import { describe, expect, it } from 'vitest';
import { adaptiveDeviceLayout, cardNodes, withinCardBudget } from '../src/binding/AdaptiveDeviceLayout';

describe('adaptive device layout', () => {
  it.each([0, 1, 2, 3, 4, 11])('counts only online devices and expands correctly for %i', count => {
    const online = Array.from({ length: count }, (_, i) => `device-${i}`);
    const layout = adaptiveDeviceLayout([...online, 'offline'], id => online.includes(id), online[0], new Set(), 0);
    expect(layout.onlineCount).toBe(count); expect(layout.offlineCount).toBe(1);
    expect(layout.devices.filter(d => d.expanded)).toHaveLength(count < 3 ? count : 1);
    expect(layout.devices).toHaveLength(Math.min(count, 5));
    expect(layout.devices.some(d => d.deviceId === 'offline')).toBe(false);
  });
  it('paginates, clamps and expands without modifying source inventories', () => {
    const ids = Array.from({ length: 12 }, (_, i) => `device-${i}`);
    const original = [...ids];
    expect(adaptiveDeviceLayout(ids, () => true, 'device-9', new Set(['device-2']), -1).devices)
      .toContainEqual({ deviceId: 'device-2', expanded: true });
    expect(adaptiveDeviceLayout(ids, () => true, 'device-9', new Set(), 100)).toMatchObject({ page: 2, pages: 3 });
    expect(adaptiveDeviceLayout(ids, () => false, 'device-9', new Set(ids), 0, true).devices[0])
      .toEqual({ deviceId: 'device-9', expanded: false });
    expect(ids).toEqual(original);
  });
  it('counts recursive tags and actual UTF-8 bytes, including nested text and files', () => {
    const elements = [{ tag: 'column_set', columns: [{ tag: 'column', elements: [
      { tag: 'button', text: { tag: 'plain_text', content: '\u00e9' } }, { tag: 'img', img_key: 'fixture' },
    ] }] }];
    expect(cardNodes(elements)).toBe(5); expect(cardNodes(null)).toBe(0);
    const bytes = Buffer.byteLength(JSON.stringify(elements));
    expect(withinCardBudget(elements, 5, bytes)).toBe(true);
    expect(withinCardBudget(elements, 4, bytes)).toBe(false);
    expect(withinCardBudget(elements, 5, bytes - 1)).toBe(false);
  });
});

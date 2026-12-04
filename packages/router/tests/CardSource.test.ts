import { describe, expect, it } from 'vitest';
import { cardSourceLabel, deviceSourceElement, escapeCardSource } from '../src/utils/CardSource';

describe('card source presentation', () => {
  it('uses the owning user/device pair and escapes labels without changing routing IDs', () => {
    const requests: string[][] = [];
    const element = deviceSourceElement('owner-a', 'device-a', (owner, device) => {
      requests.push([owner, device]);
      return '[Other](https://example.com) <at id=all>\u202e';
    });
    expect(requests).toEqual([['owner-a', 'device-a']]);
    expect(element.content).toContain('\\[Other\\]');
    expect(element.content).toContain('&lt;at id=all&gt;');
    expect(element.content).not.toContain('\u202e');
    expect(element.content).not.toContain('<at');
  });

  it('retains a device-specific fallback when optional presentation is unavailable', () => {
    expect(cardSourceLabel('owner-a', 'device-a')).toBe('device-a');
    expect(cardSourceLabel('owner-a', 'device-b', () => { throw new Error('metadata unavailable'); })).toBe('device-b');
    expect(cardSourceLabel('owner-a', 'device-c', () => '\u202e\n')).toBe('device-c');
    expect(escapeCardSource('A & B `label`')).toBe('A &amp; B \\`label\\`');
  });
});

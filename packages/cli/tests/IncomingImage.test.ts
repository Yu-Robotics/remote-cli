import { describe, expect, it } from 'vitest';
import { normalizeIncomingImage } from '../src/utils/IncomingImage';
import { MAX_IMAGE_BYTES, sniffImageMime, validateImageBlock } from '../src/utils/ImageValidation';
import { imageSamples } from './fixtures/imageSamples';

describe('inbound image MIME normalization', () => {
  it.each(Object.entries(imageSamples))('preserves %s bytes and overrides a stale label', (mimeType, data) => {
    const input = { type: 'image', data, mimeType: 'image/png', metadata: 'not forwarded' };
    expect(normalizeIncomingImage(input)).toEqual({ type: 'image', data, mimeType });
    expect(input.mimeType).toBe('image/png');
    expect(sniffImageMime(Buffer.from(data, 'base64'))).toBe(mimeType);
  });

  it.each([null, undefined, false, 1, 'image', [], {}, { type: 'text' },
    { type: 'image', data: 1, mimeType: 'image/png' }, { type: 'image', data: imageSamples['image/png'] },
    ...['', '!!!!', 'AA=A', 'AB==', 'AA', '_w==', '-w==', '====', 'AA===', 'AAAA=',
      imageSamples['image/png'] + '\n', ' ' + imageSamples['image/png'],
      'data:image/png;base64,' + imageSamples['image/png'], Buffer.from('<svg/>').toString('base64')]
      .map(data => ({ type: 'image', data, mimeType: 'image/png' })),
  ])('rejects malformed or unrecognized input (%j)', input => {
    expect(() => normalizeIncomingImage(input)).toThrow('Invalid image attachment');
  });

  it('keeps the stricter output contract and its separate size limit', () => {
    const legacy = { type: 'image', data: imageSamples['image/jpeg'], mimeType: 'image/png' };
    expect(validateImageBlock(legacy)).toBeNull();
    expect(normalizeIncomingImage(legacy).mimeType).toBe('image/jpeg');
    const bytes = Buffer.alloc(MAX_IMAGE_BYTES + 1);
    Buffer.from(imageSamples['image/png'], 'base64').copy(bytes);
    const input = { type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' };
    expect(normalizeIncomingImage(input).data).toBe(input.data);
    expect(validateImageBlock(input)).toBeNull();
  });
});

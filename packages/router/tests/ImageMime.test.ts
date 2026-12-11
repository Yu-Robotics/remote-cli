import { describe, expect, it } from 'vitest';
import { sniffImageMime } from '../src/utils/ImageMime';
import { sniffImageMime as cliMime } from '../../cli/src/utils/ImageValidation';
import { imageSamples } from '../../cli/tests/fixtures/imageSamples';

describe('Router image signatures', () => {
  it.each(Object.entries(imageSamples))('recognizes real %s bytes consistently with the CLI', (mime, data) => {
    const bytes = Buffer.from(data, 'base64');
    expect(sniffImageMime(bytes)).toBe(mime);
    expect(sniffImageMime(bytes)).toBe(cliMime(bytes));
  });
  it.each([Buffer.alloc(0), Buffer.from('unknown'), Buffer.from('GIF89'), Buffer.from('RIFFabcdWAVE'),
    Buffer.from('000001000000', 'hex'), Buffer.from('89504e470d0a1a', 'hex'),
    Buffer.from([...Buffer.from('GIF89a')].map(byte => byte | 0x80)), null,
  ])('rejects unrecognized signatures (%j)', bytes => {
    expect(sniffImageMime(bytes as Buffer)).toBeNull();
    expect(sniffImageMime(bytes as Buffer)).toBe(cliMime(bytes as Buffer));
  });
  it('accepts alternate GIF and big-endian TIFF signatures', () => {
    expect(sniffImageMime(Buffer.from('GIF87a'))).toBe('image/gif');
    expect(sniffImageMime(Buffer.from('4d4d002a', 'hex'))).toBe('image/tiff');
  });
});

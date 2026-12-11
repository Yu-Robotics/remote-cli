import type { ImageBlock } from '../types';
import { sniffImageMime } from './ImageValidation';

/** Normalize inbound labels only. Signature recognition is not full image decoding. */
export function normalizeIncomingImage(image: unknown): ImageBlock {
  const candidate = image as Partial<ImageBlock> | null;
  const invalid = () => new Error('Invalid image attachment: expected canonical base64 with a supported raster image signature.');
  if (!candidate || candidate.type !== 'image' || typeof candidate.data !== 'string'
    || typeof candidate.mimeType !== 'string') throw invalid();
  const data = candidate.data;
  if (!data.length || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw invalid();
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) throw invalid();
  const mimeType = sniffImageMime(bytes);
  if (!mimeType) throw invalid();
  // Input retains its transport/native size policy; the 2 MiB output limit is separate.
  return { type: 'image', data, mimeType };
}

import type { FeishuCardElement } from './ToolFormatter';

/** Resolve a display-only label. The original IDs remain the routing authority. */
export type CardDeviceLabel = (openId: string, deviceId: string) => string;
export interface CardDeviceSource { openId: string; deviceId: string; deviceLabel?: CardDeviceLabel }

export function cardSourceLabel(openId: string, deviceId: string, resolve?: CardDeviceLabel): string {
  let label: string | undefined;
  try { label = resolve?.(openId, deviceId); } catch { /* Optional presentation cannot revoke a valid request. */ }
  const plain = (value: string) => Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' '))
    .slice(0, 200).join('').trim();
  return (typeof label === 'string' && plain(label)) || plain(deviceId) || 'Unknown device';
}

/** Escape a plain source label for a Feishu Markdown element, including tag syntax. */
export function escapeCardSource(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\`*_{}\[\]()!|#]/g, '\\$&');
}

export function deviceSourceElement(openId: string, deviceId: string, resolve?: CardDeviceLabel): FeishuCardElement {
  return { tag: 'markdown', text_size: 'notation',
    content: deviceSourceText(openId, deviceId, resolve) };
}

export function deviceSourceText(openId: string, deviceId: string, resolve?: CardDeviceLabel): string {
  return `Device: ${escapeCardSource(cardSourceLabel(openId, deviceId, resolve))}`;
}

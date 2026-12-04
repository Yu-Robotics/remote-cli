/** Plain labels are bounded in Unicode code points, never routing selectors. */
const unsafe = /[\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}]/u;
export function isDeviceLabel(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && [...value].length <= 48 && !unsafe.test(value);
}
export function validateDeviceLabel(value: unknown): string {
  if (!isDeviceLabel(value)) throw new Error('Device labels must contain 1–48 plain characters without control or direction characters.');
  return value.trim();
}
export function meaningfulDeviceName(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() && !['Device', 'Unknown Device'].includes(value.trim()) ? value : undefined;
}
/** Escape both Markdown and Feishu XML-like mentions, including legacy unvalidated names. */
export function escapeDeviceLabel(value: string): string {
  return plainDeviceLabel(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\`*_{}\[\]()#+.!|~\-]/g, '\\$&');
}
/** Plain-text elements must not receive Markdown escapes, but still strip misleading controls. */
export function plainDeviceLabel(value: string): string {
  return value.replace(/[\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}]/gu, '\ufffd');
}
export function resolveDeviceLabel(deviceId: string, deviceName: string | undefined,
  metadata?: { alias?: string; hostname?: string; suffix: string }, duplicate = false, format: 'markdown' | 'plain' = 'markdown'): string {
  const name = metadata?.alias ?? meaningfulDeviceName(deviceName) ?? metadata?.hostname;
  const suffix = metadata?.suffix;
  const fallback = suffix ? `Device ${suffix}` : `Device ID: ${deviceId} (display metadata unavailable)`;
  const text = name ? name + (duplicate ? ` (${suffix ?? deviceId})` : '') : fallback;
  return format === 'plain' ? plainDeviceLabel(text) : escapeDeviceLabel(text);
}

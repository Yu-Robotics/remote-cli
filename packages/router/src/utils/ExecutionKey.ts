/** Internal execution identity only; never substitute it for a wire or Feishu ID. */
export function executionKey(deviceId: string, messageId: string): string {
  return JSON.stringify([deviceId, messageId]);
}

/** Presentation only: online device count never changes routing or selection. */
export function adaptiveDeviceLayout(devices: string[], online: (device: string) => boolean,
  focus: string | undefined, expanded: ReadonlySet<string>, page: number, offline = false) {
  const connected = devices.filter(online), disconnected = devices.filter(id => !online(id));
  const ordered = offline ? disconnected : connected;
  const sorted = focus && ordered.includes(focus) ? [focus, ...ordered.filter(id => id !== focus)] : ordered;
  const pages = Math.max(1, Math.ceil(sorted.length / 5));
  const currentPage = Math.max(0, Math.min(page, pages - 1));
  return { onlineCount: connected.length, offlineCount: disconnected.length, pages, page: currentPage,
    devices: sorted.slice(currentPage * 5, currentPage * 5 + 5).map(deviceId => ({ deviceId,
      expanded: !offline && (connected.length < 3 || deviceId === focus || expanded.has(deviceId)) })) };
}

export function cardNodes(value: any): number {
  if (!value || typeof value !== 'object') return 0;
  return (typeof value.tag === 'string' ? 1 : 0)
    + Object.values(value).reduce<number>((sum, child) => sum + cardNodes(child), 0);
}

export function withinCardBudget(elements: any[], nodes: number, bytes: number): boolean {
  return cardNodes(elements) <= nodes && Buffer.byteLength(JSON.stringify(elements)) <= bytes;
}

/** Display stores never establish binding authority. The source is the live JsonStore. */
export interface BindingLifetime {
  openId: string;
  deviceId: string;
  epoch: string;
  boundAt: number;
  deviceName?: string;
}
export interface DeviceMetadataAuthority {
  lifetime(openId: string, deviceId: string, scope: 'card' | 'schedule'): BindingLifetime | undefined;
  bindings(openId?: string): BindingLifetime[];
}
export function metadataKey(openId: string, deviceId: string): string { return JSON.stringify([openId, deviceId]); }
export function sameLifetime(a: BindingLifetime | undefined, b: BindingLifetime | undefined): boolean {
  return !!a && !!b && !!a.epoch && a.openId === b.openId && a.deviceId === b.deviceId && a.epoch === b.epoch && a.boundAt === b.boundAt;
}
export function record(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function validLifetime(value: unknown): value is BindingLifetime & Record<string, any> {
  return record(value) && ['openId', 'deviceId', 'epoch'].every(key => typeof value[key] === 'string' && value[key].length > 0 && value[key].length <= 200)
    && Number.isSafeInteger(value.boundAt) && value.boundAt >= 0;
}

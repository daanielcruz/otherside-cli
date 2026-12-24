/** The kinds of device an account holds; each request names its kind as the client. */
export const DEVICE_KINDS = ["cli", "app", "design_web"] as const;

export type DeviceKind = (typeof DEVICE_KINDS)[number];

const DEVICE_KIND_SET: ReadonlySet<string> = new Set(DEVICE_KINDS);

export function isDeviceKind(value: unknown): value is DeviceKind {
  return typeof value === "string" && DEVICE_KIND_SET.has(value);
}

/** In the order a settings row steps through them. */
export const NOTIFICATION_CHANNELS = [
  "auto",
  "iterm2",
  "terminal_bell",
  "iterm2_with_bell",
  "kitty",
  "ghostty",
  "notifications_disabled",
] as const;

export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

const channels: ReadonlySet<string> = new Set(NOTIFICATION_CHANNELS);
export function isNotificationChannel(value: unknown): value is NotificationChannel {
  return typeof value === "string" && channels.has(value);
}

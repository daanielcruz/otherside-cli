import type { NotificationCtx } from "@/kernel/hooks/events.ts";
import { lastInteractionTime } from "@/kernel/std/state/interaction-clock.ts";
import { sendNotification } from "./index.ts";

export const DIALOG_NOTIFICATION_DELAY_MS = 6000;

/** An unanswered dialog gets one announcement after both mount and keyboard idle. */
export function armDialogNotification(
  notification: NotificationCtx,
  options: {
    delayMs?: number;
    now?: () => number;
    lastInteraction?: () => number;
    notify?: (ctx: NotificationCtx) => void;
  } = {},
): () => void {
  const delay = options.delayMs ?? DIALOG_NOTIFICATION_DELAY_MS;
  const now = options.now ?? Date.now;
  const mountedAt = now();
  const lastInteraction = options.lastInteraction ?? lastInteractionTime;
  const notify =
    options.notify ??
    ((ctx) => {
      void sendNotification(ctx).catch(() => {});
    });
  const timer = setInterval(() => {
    if (now() - Math.max(mountedAt, lastInteraction()) < delay) return;
    clearInterval(timer);
    notify(notification);
  }, delay);
  timer.unref?.();
  return () => clearInterval(timer);
}

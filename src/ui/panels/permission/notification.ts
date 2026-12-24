import { fireNotificationHook } from "@/engine/queue/emit.ts";
import { userFacingToolName } from "@/engine/tools/tool-label.ts";
import type { PendingPermission } from "@/kernel/channels/permission.ts";
import type { NotificationCtx } from "@/kernel/hooks/events.ts";
import { noteInteraction } from "@/kernel/std/state/interaction-clock.ts";
import {
  armDialogNotification,
  DIALOG_NOTIFICATION_DELAY_MS,
} from "@/terminal-runtime/notifications/dialog-timer.ts";

export const PERMISSION_PROMPT_IDLE_MS = DIALOG_NOTIFICATION_DELAY_MS;

export function permissionPromptNotificationMessage(
  pending: Pick<PendingPermission, "toolName">,
): string {
  const toolName = userFacingToolName(pending.toolName);
  if (toolName.trim().length === 0) return "Otherside needs your attention";
  return `Otherside needs your permission to use ${toolName}`;
}

export function armPermissionPromptNotification(
  pending: Pick<PendingPermission, "toolName">,
  fire: (ctx: NotificationCtx) => void = fireNotificationHook,
  timeoutMs = PERMISSION_PROMPT_IDLE_MS,
): { cancel: () => void; markInteraction: () => void } {
  const cancel = armDialogNotification(
    {
      hook_event_name: "Notification",
      message: permissionPromptNotificationMessage(pending),
      notification_type: "permission_prompt",
    },
    {
      delayMs: timeoutMs,
      notify: fire,
    },
  );
  return {
    cancel,
    markInteraction: noteInteraction,
  };
}

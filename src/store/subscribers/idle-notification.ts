import { hasPendingLoopWakeup } from "@/engine/background/loop/dynamic.ts";
import { listRunning, subscribe as subscribeTasks } from "@/engine/background/tasks/background.ts";
import {
  listWorkflowTasks,
  subscribeWorkflowTasks,
} from "@/engine/background/workflows/runtime/store/store.ts";
import { peek as peekQuestion } from "@/kernel/channels/ask.ts";
import { peek as peekPermission } from "@/kernel/channels/permission.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import { lastInteractionTime } from "@/kernel/std/state/interaction-clock.ts";
import { appStore } from "@/store/app-store/index.ts";
import { overlayStore } from "@/store/overlay-stack/index.ts";
import { submittedPromptCountRef } from "@/store/turn-run/index.ts";
import { sendNotification } from "@/terminal-runtime";

export const DEFAULT_IDLE_NOTIFICATION_DELAY_MS = 60000;

export function armIdleNotification(options: {
  completedAt: number;
  hasSubmitted: boolean;
  delayMs: number;
  isBusy: () => boolean;
  hasDialog: () => boolean;
  hasPendingWakeup?: () => boolean;
  hasBackgroundWork?: () => boolean;
  onBackgroundChange?: (listener: () => void) => () => void;
  lastInteraction: () => number;
  notify: () => void;
  now?: () => number;
  schedule?: (callback: () => void, delay: number) => () => void;
}): () => void {
  if (!options.hasSubmitted || options.completedAt === 0 || options.isBusy()) return () => {};
  const schedule =
    options.schedule ??
    ((callback, delay) => {
      const timer = setTimeout(callback, delay);
      timer.unref?.();
      return () => clearTimeout(timer);
    });
  let cancelled = false;
  let notified = false;
  let cancelTimer = () => {};
  let stopWaiting = () => {};
  const arm = (): void => {
    cancelTimer = schedule(
      () => {
        if (cancelled || notified || options.lastInteraction() > options.completedAt) return;
        if (options.hasBackgroundWork?.()) {
          stopWaiting =
            options.onBackgroundChange?.(() => {
              if (cancelled || options.hasBackgroundWork?.()) return;
              stopWaiting();
              arm();
            }) ?? (() => {});
          return;
        }
        if (options.isBusy() || options.hasDialog() || options.hasPendingWakeup?.()) return;
        if ((options.now ?? Date.now)() - options.completedAt < options.delayMs) return;
        notified = true;
        options.notify();
      },
      Math.min(2147483647, options.delayMs),
    );
  };
  arm();
  return () => {
    cancelled = true;
    cancelTimer();
    stopWaiting();
  };
}

export function startIdleNotificationSubscriber(): () => void {
  let { busy, queryCompletedAt } = appStore.getState().view;
  let notifiedAt = 0;
  let cancel = () => {};
  const unsubscribe = appStore.subscribe(() => {
    const next = appStore.getState().view;
    if (next.busy === busy && next.queryCompletedAt === queryCompletedAt) return;
    busy = next.busy;
    queryCompletedAt = next.queryCompletedAt;
    cancel();
    if (busy || queryCompletedAt === notifiedAt) return;
    const completedAt = queryCompletedAt;
    cancel = armIdleNotification({
      completedAt,
      hasSubmitted: submittedPromptCountRef.current > 0,
      delayMs:
        resolveConfig(process.cwd()).messageIdleNotifThresholdMs ??
        DEFAULT_IDLE_NOTIFICATION_DELAY_MS,
      isBusy: () => appStore.getState().view.busy,
      hasDialog: () =>
        overlayStore.getState().openStack.length > 0 ||
        peekQuestion() !== null ||
        peekPermission() !== null,
      hasPendingWakeup: hasPendingLoopWakeup,
      hasBackgroundWork: () =>
        listRunning().some(
          (task) => task.kind === "agent" && task.isBackgrounded && task.parkedAt === undefined,
        ) || listWorkflowTasks().some((task) => task.status === "running"),
      onBackgroundChange: (listener) => {
        const stopTasks = subscribeTasks(listener);
        const stopWorkflows = subscribeWorkflowTasks(listener);
        return () => {
          stopTasks();
          stopWorkflows();
        };
      },
      lastInteraction: lastInteractionTime,
      notify: () => {
        notifiedAt = completedAt;
        void sendNotification({
          hook_event_name: "Notification",
          message: "Otherside is waiting for your input",
          notification_type: "idle_prompt",
        }).catch(() => {});
      },
    });
  });
  return () => {
    unsubscribe();
    cancel();
  };
}

import { writeSync } from "node:fs";
import type { UserConfig } from "@/kernel/config/config.ts";
import type { NotificationChannel } from "@/kernel/config/notification-channels.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import type { NotificationCtx } from "@/kernel/hooks/events.ts";
import { fireConfiguredHooks } from "@/kernel/hooks/handler.ts";
import { type HookSessionContext, readHookSessionContext } from "@/kernel/hooks/session-context.ts";
import { env } from "@/kernel/std/proc/env.ts";
import { readAttacherCapabilities } from "../host/environment.ts";
import { isAppleTerminalBellDisabled } from "./apple-bell.ts";

interface NotificationRuntime {
  config: UserConfig;
  context?: HookSessionContext;
  terminal: string | undefined;
  mux: "tmux" | "screen" | null;
  write: (text: string) => void;
  random: () => number;
  appleBellDisabled: () => Promise<boolean>;
  hooks: (config: UserConfig, ctx: NotificationCtx) => Promise<unknown>;
}

export async function resolveNotificationChannel(
  preferred: NotificationChannel,
  runtime: Pick<NotificationRuntime, "terminal" | "appleBellDisabled">,
): Promise<Exclude<NotificationChannel, "auto"> | null> {
  if (preferred !== "auto") return preferred;
  switch (runtime.terminal) {
    case "iTerm.app":
      return "iterm2";
    case "kitty":
      return "kitty";
    case "ghostty":
      return "ghostty";
    case "Apple_Terminal":
      return (await runtime.appleBellDisabled()) ? "terminal_bell" : null;
    default:
      return null;
  }
}

/** Runs the Notification hooks with the session's context, without alerting the terminal. */
export async function fireNotificationHooks(
  notification: NotificationCtx,
  runtime: Pick<NotificationRuntime, "config" | "context" | "hooks"> = defaultRuntime(),
): Promise<void> {
  await runtime.hooks(runtime.config, { ...runtime.context, ...notification });
}

export async function sendNotification(
  notification: NotificationCtx,
  runtime: NotificationRuntime = defaultRuntime(),
): Promise<void> {
  await fireNotificationHooks(notification, runtime);
  const channel = await resolveNotificationChannel(
    runtime.config.preferredNotifChannel ?? "auto",
    runtime,
  );
  const title = notification.title || "Otherside";
  const message = notification.message;
  const osc = (...parts: (string | number)[]): string =>
    `\x1b]${parts.join(";")}${runtime.terminal === "kitty" ? "\x1b\\" : "\x07"}`;
  const emit = (...parts: (string | number)[]): void => {
    const sequence = osc(...parts);
    const escaped = sequence.replaceAll("\x1b", "\x1b\x1b");
    runtime.write(
      runtime.mux === "tmux"
        ? `\x1bPtmux;${escaped}\x1b\\`
        : runtime.mux === "screen"
          ? `\x1bP${escaped}\x1b\\`
          : sequence,
    );
  };
  try {
    switch (channel) {
      case "iterm2":
      case "iterm2_with_bell":
        emit(9, sanitize(notification.title ? `${notification.title}: ${message}` : message));
        if (channel === "iterm2_with_bell") runtime.write("\x07");
        break;
      case "kitty": {
        const id = Math.floor(runtime.random() * 10000);
        emit(99, `i=${id}:d=0:p=title`, sanitize(title));
        emit(99, `i=${id}:p=body`, sanitize(message));
        emit(99, `i=${id}:d=1:a=focus`, "");
        break;
      }
      case "ghostty":
        emit(777, "notify", sanitize(title), sanitize(message));
        break;
      case "terminal_bell":
        runtime.write("\x07");
        break;
      case "notifications_disabled":
      case null:
        break;
    }
  } catch {
    // A terminal that has closed must not interrupt the active turn.
  }
}

function sanitize(text: string): string {
  return Array.from(text, (char) => {
    const code = char.charCodeAt(0);
    return code < 32 || (code >= 127 && code <= 159) ? " " : char;
  }).join("");
}

function defaultRuntime(): NotificationRuntime {
  const caps = readAttacherCapabilities();
  const context = readHookSessionContext();
  return {
    context,
    config: resolveConfig(context.cwd ?? process.cwd()),
    terminal: caps?.terminal ?? env.terminal,
    mux: caps ? (caps.mux ?? null) : process.env.TMUX ? "tmux" : process.env.STY ? "screen" : null,
    write: (text) => {
      if (process.stdout.isTTY) writeSync(1, text);
    },
    random: Math.random,
    appleBellDisabled: isAppleTerminalBellDisabled,
    hooks: async (config, ctx) =>
      fireConfiguredHooks(config, "Notification", { kind: "Notification", ctx }),
  };
}

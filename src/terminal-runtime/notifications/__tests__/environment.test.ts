import { expect, test } from "bun:test";
import type { NotificationChannel } from "@/kernel/config/notification-channels.ts";
import { detectTerminal } from "@/kernel/std/proc/env.ts";
import { resolveNotificationChannel } from "../index.ts";

const cases: Array<[NodeJS.ProcessEnv, string, Exclude<NotificationChannel, "auto"> | null]> = [
  [{ TERM_PROGRAM: "iTerm.app" }, "iTerm.app", "iterm2"],
  [{ TERM_PROGRAM: "kitty" }, "kitty", "kitty"],
  [{ TERM_PROGRAM: "ghostty" }, "ghostty", "ghostty"],
  [{ TERM_PROGRAM: "Apple_Terminal" }, "Apple_Terminal", null],
  [{ TERM: "xterm-ghostty", TERM_PROGRAM: "vscode" }, "ghostty", "ghostty"],
  [{ TERM: "xterm-kitty", TERM_PROGRAM: "iTerm.app" }, "kitty", "kitty"],
  [{ KITTY_WINDOW_ID: "7" }, "kitty", "kitty"],
  [{ TMUX: "/fictional/mux", KITTY_WINDOW_ID: "7" }, "tmux", null],
  [{ STY: "fictional", KITTY_WINDOW_ID: "7" }, "screen", null],
  [{ TMUX: "/fictional/mux", TERM_PROGRAM: "iTerm.app" }, "iTerm.app", "iterm2"],
  [{ TERM_PROGRAM: "tmux", LC_TERMINAL: "iTerm2" }, "tmux", null],
  [{ CURSOR_TRACE_ID: "fictional", TERM: "xterm-kitty" }, "cursor", null],
  [
    { VSCODE_GIT_ASKPASS_MAIN: "/Fictional/CURSOR/askpass", TERM_PROGRAM: "iTerm.app" },
    "cursor",
    null,
  ],
  [{ TERM_PROGRAM: "Devin Desktop" }, "windsurf", null],
  [
    {
      VSCODE_GIT_ASKPASS_MAIN: "C:\\AppData\\Local\\Programs\\Devin\\askpass",
      TERM_PROGRAM: "iTerm.app",
    },
    "windsurf",
    null,
  ],
  [{ __CFBundleIdentifier: "fictional.Devin", TERM_PROGRAM: "ghostty" }, "windsurf", null],
  [{ TERM_PROGRAM: "unknown", KITTY_WINDOW_ID: "7" }, "unknown", null],
  [{ KONSOLE_VERSION: "1", KITTY_WINDOW_ID: "7" }, "konsole", null],
];

test.each(cases)("terminal environment %j selects %s", async (variables, terminal, channel) => {
  expect(detectTerminal(variables)).toBe(terminal);
  expect(
    await resolveNotificationChannel("auto", { terminal, appleBellDisabled: async () => false }),
  ).toBe(channel);
});

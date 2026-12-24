import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import {
  NOTIFICATION_CHANNELS,
  type NotificationChannel,
} from "@/kernel/config/notification-channels.ts";
import { SETTING_REGISTRY } from "@/kernel/config/registry.ts";
import {
  _resetHookEntryProviderForTests,
  fireConfiguredHooks,
  registerHookEntryProvider,
} from "@/kernel/hooks/handler.ts";
import { isAppleTerminalBellDisabled } from "../apple-bell.ts";
import { resolveNotificationChannel, sendNotification } from "../index.ts";

const notification = {
  hook_event_name: "Notification" as const,
  message: "Ready",
  notification_type: "idle_prompt",
};
function runtime(channel: NotificationChannel, terminal = "iTerm.app") {
  const writes: string[] = [];
  return {
    config: { ...DEFAULT_CONFIG, preferredNotifChannel: channel },
    terminal,
    mux: null as "tmux" | "screen" | null,
    write: (text: string) => {
      writes.push(text);
    },
    random: () => 0.1234,
    appleBellDisabled: async () => false,
    hooks: async () => {},
    writes,
  };
}

describe("notification channels", () => {
  test.each([
    ["iTerm.app", "iterm2"],
    ["kitty", "kitty"],
    ["ghostty", "ghostty"],
    ["Apple_Terminal", null],
    ["tmux", null],
    ["vscode", null],
    ["unknown", null],
  ] as const)("auto selects %s", async (terminal, expected) => {
    expect(await resolveNotificationChannel("auto", runtime("auto", terminal))).toBe(expected);
  });
  test.each(
    NOTIFICATION_CHANNELS.filter((channel) => channel !== "auto"),
  )("explicit %s", async (channel) => {
    expect(await resolveNotificationChannel(channel, runtime(channel))).toBe(channel);
  });
  test("Apple Terminal auto requires a disabled profile bell", async () => {
    const host = runtime("auto", "Apple_Terminal");
    host.appleBellDisabled = async () => true;
    expect(await resolveNotificationChannel("auto", host)).toBe("terminal_bell");
  });
  test.each([
    ["iterm2", ["\x1b]9;Ready\x07"]],
    ["iterm2_with_bell", ["\x1b]9;Ready\x07", "\x07"]],
    [
      "kitty",
      [
        "\x1b]99;i=1234:d=0:p=title;Otherside\x07",
        "\x1b]99;i=1234:p=body;Ready\x07",
        "\x1b]99;i=1234:d=1:a=focus;\x07",
      ],
    ],
    ["ghostty", ["\x1b]777;notify;Otherside;Ready\x07"]],
    ["terminal_bell", ["\x07"]],
    ["notifications_disabled", []],
  ] as const)("writes exact bytes for %s", async (channel, bytes) => {
    const host = runtime(channel);
    await sendNotification(notification, host);
    expect(host.writes).toEqual([...bytes]);
  });
  test("kitty terminal uses ST for every OSC", async () => {
    const host = runtime("iterm2", "kitty");
    await sendNotification(notification, host);
    expect(host.writes).toEqual(["\x1b]9;Ready\x1b\\"]);
  });
  test.each(["tmux", "screen"] as const)("wraps %s and leaves bell raw", async (mux) => {
    const host = runtime("iterm2_with_bell");
    host.mux = mux;
    await sendNotification(notification, host);
    expect(host.writes).toEqual([
      `\x1bP${mux === "tmux" ? "tmux;" : ""}\x1b\x1b]9;Ready\x07\x1b\\`,
      "\x07",
    ]);
  });
  test("sanitizes controls and prefixes only an explicit title", async () => {
    const host = runtime("ghostty");
    await sendNotification({ ...notification, title: "Task\x1b", message: "A\nB\x7f\x9f" }, host);
    expect(host.writes).toEqual(["\x1b]777;notify;Task ;A B  \x07"]);
  });
  test("awaits hooks before writing, including disabled notifications", async () => {
    const host = runtime("iterm2");
    host.hooks = async () => {
      await Promise.resolve();
      host.writes.push("hook");
    };
    await sendNotification(notification, host);
    expect(host.writes).toEqual(["hook", "\x1b]9;Ready\x07"]);
    host.config.preferredNotifChannel = "notifications_disabled";
    host.writes.length = 0;
    await sendNotification(notification, host);
    expect(host.writes).toEqual(["hook"]);
  });
  test("filters configured and plugin hooks by notification type", async () => {
    registerHookEntryProvider(() => [{ matcher: "permission_prompt", command: "exit 3" }]);
    try {
      expect(
        await fireConfiguredHooks(
          {
            ...DEFAULT_CONFIG,
            hooks: { Notification: [{ matcher: "auth_success", command: "exit 3" }] },
          },
          "Notification",
          { kind: "Notification", ctx: notification },
        ),
      ).toEqual([]);
    } finally {
      _resetHookEntryProviderForTests();
    }
  });
  test("registry validates user settings", () => {
    const setting = SETTING_REGISTRY.find((entry) => entry.key === "preferredNotifChannel")!;
    for (const channel of NOTIFICATION_CHANNELS) expect(setting.validate?.(channel)).toBe(channel);
    expect(setting.validate?.("invalid")).toBeUndefined();
  });
  test.each([
    false,
    true,
    undefined,
  ])("reads profile Bell=%s without system processes", async (bell) => {
    const outputs = [
      "Fictional Profile",
      "<plist/>",
      JSON.stringify({ "Window Settings": { "Fictional Profile": { Bell: bell } } }),
    ];
    expect(
      await isAppleTerminalBellDisabled(async () => ({
        code: 0,
        stdout: outputs.shift() ?? "",
        stderr: "",
      })),
    ).toBe(bell === false);
  });
});

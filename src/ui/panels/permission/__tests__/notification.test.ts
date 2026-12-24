import { expect, spyOn, test } from "bun:test";
import type { NotificationCtx } from "@/kernel/hooks/events.ts";
import { noteInteraction } from "@/kernel/std/state/interaction-clock.ts";
import { armPermissionPromptNotification } from "../notification.ts";

test("permission notice polls global interaction idle once per interval", () => {
  const baseline = Date.now();
  let now = baseline;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const timer = setInterval(() => {}, 2147483647);
  const intervals = spyOn(globalThis, "setInterval").mockReturnValue(timer);
  const notices: NotificationCtx[] = [];
  noteInteraction(baseline);
  const pending = armPermissionPromptNotification({ toolName: "Bash" }, (ctx) => {
    notices.push(ctx);
  });
  try {
    expect(intervals).toHaveBeenCalledTimes(1);
    const [poll, delay] = intervals.mock.calls[0] ?? [];
    expect(delay).toBe(6000);
    if (typeof poll !== "function") throw new Error("Missing notification poll");
    now = baseline + 5000;
    noteInteraction();
    now = baseline + 6000;
    poll();
    expect(notices).toEqual([]);
    now = baseline + 12000;
    poll();
    expect(notices).toEqual([
      {
        hook_event_name: "Notification",
        message: "Otherside needs your permission to use Bash",
        notification_type: "permission_prompt",
      },
    ]);
  } finally {
    pending.cancel();
    clearInterval(timer);
    intervals.mockRestore();
    clock.mockRestore();
    noteInteraction();
  }
});

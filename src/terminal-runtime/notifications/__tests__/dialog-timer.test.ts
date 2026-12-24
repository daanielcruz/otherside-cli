import { expect, test } from "bun:test";
import { armDialogNotification } from "../dialog-timer.ts";

const notice = {
  hook_event_name: "Notification" as const,
  message: "Otherside needs your input",
  notification_type: "elicitation_dialog",
};

test("dialog timer waits for mount and keyboard idle and fires only once", async () => {
  let now = 100;
  let interaction = 0;
  let count = 0;
  const cancel = armDialogNotification(notice, {
    delayMs: 5,
    now: () => now,
    lastInteraction: () => interaction,
    notify: () => {
      count++;
    },
  });
  try {
    await Bun.sleep(10);
    expect(count).toBe(0);
    now = 106;
    interaction = 104;
    await Bun.sleep(10);
    expect(count).toBe(0);
    now = 110;
    await Bun.sleep(10);
    expect(count).toBe(1);
    await Bun.sleep(10);
    expect(count).toBe(1);
  } finally {
    cancel();
  }
});

test("answered dialog cancels its announcement", async () => {
  let count = 0;
  const cancel = armDialogNotification(notice, {
    delayMs: 5,
    notify: () => {
      count++;
    },
  });
  cancel();
  await Bun.sleep(15);
  expect(count).toBe(0);
});

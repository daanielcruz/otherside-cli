import { expect, spyOn, test } from "bun:test";
import * as terminal from "@/terminal-runtime";
import { type Phase, startOAuthRedirect } from "../flow.ts";

const provider = { id: "openai" as const, label: "Fictional service", hint: "", signedIn: false };

test("successful OAuth sends auth_success after authentication", async () => {
  const notify = spyOn(terminal, "sendNotification").mockResolvedValue();
  const phases: Phase[] = [];
  try {
    startOAuthRedirect(
      provider,
      async () => {},
      (phase) => phases.push(phase),
    );
    await Bun.sleep(5);
    expect(phases.some((phase) => phase.kind === "oauth" && phase.status === "ok")).toBe(true);
    expect(notify).toHaveBeenCalledWith({
      hook_event_name: "Notification",
      message: "Otherside login successful",
      notification_type: "auth_success",
    });
  } finally {
    notify.mockRestore();
  }
});

test("failed OAuth does not announce success", async () => {
  const notify = spyOn(terminal, "sendNotification").mockResolvedValue();
  try {
    startOAuthRedirect(
      provider,
      async () => {
        throw new Error("Fictional failure");
      },
      () => {},
    );
    await Bun.sleep(5);
    expect(notify).not.toHaveBeenCalled();
  } finally {
    notify.mockRestore();
  }
});

import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import type { NotificationCtx } from "@/kernel/hooks/events.ts";
import { fireConfiguredHooks } from "@/kernel/hooks/handler.ts";
import { payloadFor } from "@/kernel/hooks/payload.ts";
import { sendNotification } from "../index.ts";

const types = [
  "permission_prompt",
  "idle_prompt",
  "auth_success",
  "elicitation_dialog",
  "agent_needs_input",
  "agent_completed",
  "elicitation_url_dialog",
  "worker_permission_prompt",
  "elicitation_complete",
  "push_notification",
  "computer_use_enter",
  "computer_use_exit",
  "quota_auto_resume_fired",
  "quota_auto_resume_stale",
  "quota_auto_resume_disabled",
  "model_refusal_fallback",
  "auth_storage_failure",
  "plugin_notification",
];

describe("Notification payload", () => {
  test.each(types)("%s carries the session envelope and unchanged hook text", async (type) => {
    const context = {
      sessionId: "fictional-session",
      transcriptPath: "/fictional/project/session.jsonl",
      cwd: "/fictional/project",
    };
    let received: NotificationCtx | undefined;
    const config = { ...DEFAULT_CONFIG, preferredNotifChannel: "notifications_disabled" as const };
    await sendNotification(
      {
        hook_event_name: "Notification",
        message: "Fictional\nmessage",
        title: "Fictional title",
        notification_type: type,
      },
      {
        config,
        context,
        terminal: "unknown",
        mux: null,
        random: () => 0,
        appleBellDisabled: async () => false,
        write: () => {
          throw new Error("disabled channel wrote to the terminal");
        },
        hooks: async (_config, ctx) => {
          received = ctx;
        },
      },
    );
    if (!received) throw new Error("notification hook was not invoked");
    expect(payloadFor({ kind: "Notification", ctx: received })).toEqual({
      hook_event_name: "Notification",
      session_id: "fictional-session",
      transcript_path: "/fictional/project/session.jsonl",
      cwd: "/fictional/project",
      notification_type: type,
      message: "Fictional\nmessage",
      title: "Fictional title",
    });
    const outcomes = await fireConfiguredHooks(
      { ...config, hooks: { Notification: [{ matcher: type, command: "cat" }] } },
      "Notification",
      { kind: "Notification", ctx: received },
    );
    expect(outcomes).toHaveLength(1);
    const outcome = outcomes[0];
    if (outcome?.kind !== "ok") throw new Error("matching hook did not execute");
    expect(JSON.parse(outcome.stdout)).toEqual(payloadFor({ kind: "Notification", ctx: received }));
  });
  test("an omitted title stays omitted from hooks", () => {
    expect(
      payloadFor({
        kind: "Notification",
        ctx: {
          hook_event_name: "Notification",
          notification_type: "idle_prompt",
          message: "Ready",
        },
      }),
    ).toEqual({
      hook_event_name: "Notification",
      notification_type: "idle_prompt",
      message: "Ready",
    });
  });
});

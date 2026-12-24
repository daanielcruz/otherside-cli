import { expect, spyOn, test } from "bun:test";
import { clear, peek, resolveGroup } from "@/kernel/channels/ask.ts";
import * as hooks from "@/kernel/hooks/handler.ts";
import { answerInbound, deliverInboundNotice } from "@/kernel/mcp/protocol/inbound.ts";
import * as terminal from "@/terminal-runtime";
import { serveElicitation } from "../elicitation.ts";

test.each([
  "form",
  "url",
])("unanswered %s elicitation arms its own notification and cancels on answer", async (mode) => {
  let cancelled = false;
  const fire = spyOn(hooks, "fireConfiguredHooks").mockResolvedValue([]);
  const notify = spyOn(terminal, "sendNotification").mockResolvedValue();
  const arm = spyOn(terminal, "armDialogNotification").mockImplementation(() => () => {
    cancelled = true;
  });
  const stop = serveElicitation();
  try {
    const result = answerInbound({
      server: "fictional-server",
      method: "elicitation/create",
      params: { message: "Fictional request", mode, url: "https://example.test/request" },
      signal: new AbortController().signal,
    });
    await Bun.sleep(5);
    const pending = peek();
    if (!pending) throw new Error("elicitation dialog was not opened");
    expect(arm).toHaveBeenCalledWith({
      hook_event_name: "Notification",
      message: "Otherside needs your input",
      notification_type: mode === "url" ? "elicitation_url_dialog" : "elicitation_dialog",
    });
    resolveGroup(pending.id, { declined: true, reason: "cancel" });
    await result;
    expect(cancelled).toBe(true);
    const notifications = fire.mock.calls.filter((call) => call[1] === "Notification");
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.[2]).toMatchObject({
      kind: "Notification",
      ctx: {
        hook_event_name: "Notification",
        message: 'Elicitation response for server "fictional-server": cancel',
        notification_type: "elicitation_response",
      },
    });
    expect(notify).not.toHaveBeenCalled();
  } finally {
    clear();
    stop();
    arm.mockRestore();
    notify.mockRestore();
    fire.mockRestore();
  }
});

test.each([
  "override",
  "failure",
] as const)("elicitation response notification uses the final action after a hook %s", async (scenario) => {
  const fire = spyOn(hooks, "fireConfiguredHooks").mockImplementation(async (_config, event) => {
    if (event !== "elicitationResult") return [];
    if (scenario === "failure") throw new Error("Fixture hook failed");
    return [{ kind: "ok", stdout: '{"action":"decline"}', stderr: "", exit: 0 }];
  });
  const stop = serveElicitation();
  try {
    const answer = answerInbound({
      server: "fictional-server",
      method: "elicitation/create",
      params: { message: "Fictional request", mode: "form" },
      signal: new AbortController().signal,
    });
    await Bun.sleep(5);
    const pending = peek();
    if (pending === null) throw new Error("Missing elicitation dialog");
    resolveGroup(pending.id, { declined: true, reason: "cancel" });
    const action = scenario === "override" ? "decline" : "cancel";
    expect(await answer).toEqual({ result: { action } });
    const notification = fire.mock.calls.find((call) => call[1] === "Notification");
    expect(notification?.[2]).toMatchObject({
      kind: "Notification",
      ctx: {
        notification_type: "elicitation_response",
        message: `Elicitation response for server "fictional-server": ${action}`,
      },
    });
  } finally {
    clear();
    stop();
    fire.mockRestore();
  }
});

test("elicitation answered by a hook has no user-response notification", async () => {
  const fire = spyOn(hooks, "fireConfiguredHooks").mockResolvedValue([
    { kind: "ok", stdout: '{"action":"accept"}', stderr: "", exit: 0 },
  ]);
  const stop = serveElicitation();
  try {
    expect(
      await answerInbound({
        server: "fictional-server",
        method: "elicitation/create",
        params: { message: "Fictional request", mode: "form" },
        signal: new AbortController().signal,
      }),
    ).toEqual({ result: { action: "accept" } });
    expect(fire.mock.calls.map((call) => call[1])).toEqual(["elicitation"]);
    expect(peek()).toBeNull();
  } finally {
    clear();
    stop();
    fire.mockRestore();
  }
});

test("server completion runs hooks without terminal output and unregisters on teardown", () => {
  const notify = spyOn(terminal, "sendNotification").mockResolvedValue();
  const fire = spyOn(hooks, "fireConfiguredHooks").mockResolvedValue([]);
  const stop = serveElicitation();
  const notice = {
    server: "fictional-server",
    method: "notifications/elicitation/complete",
    params: { elicitationId: "fictional-request" },
  };
  try {
    deliverInboundNotice(notice);
    expect(fire).toHaveBeenCalledTimes(1);
    expect(fire.mock.calls[0]?.[1]).toBe("Notification");
    expect(fire.mock.calls[0]?.[2]).toMatchObject({
      kind: "Notification",
      ctx: {
        hook_event_name: "Notification",
        message: 'MCP server "fictional-server" confirmed elicitation fictional-request complete',
        notification_type: "elicitation_complete",
      },
    });
    expect(notify).not.toHaveBeenCalled();
    stop();
    deliverInboundNotice(notice);
    expect(fire).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
  } finally {
    stop();
    notify.mockRestore();
    fire.mockRestore();
  }
});

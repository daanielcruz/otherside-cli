import { describe, expect, it } from "bun:test";
import { summarizeArgs } from "@/ui/transcript/tool-render/args.ts";
import { payloadFromResult } from "@/ui/transcript/tool-render/payload.ts";

function sendMessagePayload(result: unknown): ReturnType<typeof payloadFromResult> {
  return payloadFromResult({
    name: "SendMessage",
    content: JSON.stringify(result),
    args: { to: "fork-1", message: "keep going" },
  });
}

describe("SendMessage transcript payload", () => {
  it("shows the routing warning instead of a field count", () => {
    const warning =
      "routing ignored: agent fork-1 already runs codex/gpt-6.1-terra. Omit `routing` unless the agent must move to a different provider/model.";
    expect(sendMessagePayload({ delivered: true, to: "fork-1", resumed: false, warning })).toEqual({
      kind: "preview",
      text: warning,
    });
  });

  it("shows the refusal reason when delivery failed", () => {
    const reason = 'MultiProviderDisabled: the "Multi-provider" setting is off.';
    expect(
      sendMessagePayload({
        delivered: false,
        to: "fork-1",
        code: "route_rejected",
        reason,
        knownAgents: "fork-1",
      }),
    ).toEqual({ kind: "preview", text: reason });
  });

  it("leaves a plain delivery to the generic preview", () => {
    expect(sendMessagePayload({ delivered: true, to: "fork-1", resumed: true })).toEqual({
      kind: "preview",
      text: "3 fields",
    });
  });
});

describe("SendMessage call header", () => {
  it("labels the row with the summary whatever the argument order", () => {
    const header = summarizeArgs("SendMessage", {
      message: "a long self-contained prompt",
      to: "fork-1",
      summary: "Use the mcp add command",
    });
    expect(header).toBe("to=fork-1, summary=Use the mcp add command");
  });

  it("shows the message when no summary is given", () => {
    const header = summarizeArgs("SendMessage", { to: "fork-1", message: "keep going" });
    expect(header).toBe("to=fork-1, message=keep going");
  });
});

import { afterEach, describe, expect, it } from "bun:test";
import {
  agentMessageFromAttachment,
  agentMessageFromUserRecord,
} from "@/engine/agents/agent-message.ts";
import { agentMessageAddressing } from "@/engine/agents/agent-message-parties.ts";
import {
  addressedMessageText,
  clear as clearInboxes,
  type InboxMessage,
  inboxMessageNotification,
  readAddressedMessageText,
  readInboxMessageNotification,
  registerMainAgent,
} from "@/engine/agents/inbox.ts";
import {
  clear as clearBackgroundTasks,
  setForkId,
  startTask,
} from "@/engine/background/tasks/background.ts";
import type { AttachmentRecord } from "@/engine/session/record/schema.ts";
import { MAIN_PARTY, readAgentMessageAddressing } from "@/kernel/std/types/agent-message.ts";

afterEach(() => {
  clearInboxes();
  clearBackgroundTasks();
});

function inboxMessage(overrides: Partial<InboxMessage> = {}): InboxMessage {
  return {
    id: "msg_1_a",
    to: "session-main",
    from: "worker-7",
    message: "Found **two** callers.\nBoth go through the shared client.",
    enqueuedAt: 0,
    delivered: true,
    ...overrides,
  };
}

function deliveryAttachment(notification: string): AttachmentRecord {
  return {
    type: "attachment",
    ts: "2026-01-01T00:00:00.000Z",
    attachment: {
      type: "queued_command",
      prompt: notification,
      commandMode: "task-notification",
      isMeta: true,
    },
  };
}

describe("addressed message text", () => {
  it("reads back exactly what addressing wrote", () => {
    const parts = { message: "line one\n[not a header]\nline three", from: "w1", replyTo: "msg_9" };
    expect(readAddressedMessageText(addressedMessageText(parts))).toEqual(parts);
    expect(readAddressedMessageText(addressedMessageText({ message: "x", from: "main" }))).toEqual({
      message: "x",
      from: "main",
    });
  });

  it("leaves text without its marks whole", () => {
    expect(readAddressedMessageText("[draft] notes\nmore")).toEqual({
      message: "[draft] notes\nmore",
    });
    expect(readAddressedMessageText("plain")).toEqual({ message: "plain" });
  });

  it("reads a delivery notification back to its addressed text, escapes and all", () => {
    const message = inboxMessage({ message: "a </summary> & <b>tag</b> &amp; done" });
    expect(readInboxMessageNotification(inboxMessageNotification(message))).toBe(
      addressedMessageText(message),
    );
    expect(readInboxMessageNotification("<task-notification>x</task-notification>")).toBeNull();
  });
});

describe("agent message addressing", () => {
  it("names a sending agent by the definition and task it runs", () => {
    registerMainAgent("session-main");
    const task = startTask({
      parentToolCallId: "call-1",
      agentName: "Generalist",
      agentId: "generalist",
      description: "Find the HTTP client",
    });

    expect(agentMessageAddressing({ from: task.id, to: "session-main", replyTo: "msg_0" })).toEqual(
      {
        from: {
          kind: "agent",
          id: task.id,
          agentType: "generalist",
          description: "Find the HTTP client",
        },
        to: MAIN_PARTY,
        replyTo: "msg_0",
      },
    );
  });

  it("finds an agent by the fork id it was addressed by", () => {
    const task = startTask({ parentToolCallId: "call-2", agentName: "Explorer" });
    setForkId(task.id, "fork_custom_1");

    expect(agentMessageAddressing({ from: "main", to: "fork_custom_1" })).toEqual({
      from: MAIN_PARTY,
      to: { kind: "agent", id: "fork_custom_1", agentType: "Explorer" },
    });
  });

  it("keeps an address no task answers for as an agent known only by its id", () => {
    expect(agentMessageAddressing({ from: "gone-1", to: "gone-2" })).toEqual({
      from: { kind: "agent", id: "gone-1" },
      to: { kind: "agent", id: "gone-2" },
    });
  });

  it("reads stored addressing back and rejects anything else", () => {
    const addressing = {
      from: { kind: "agent", id: "a1", agentType: "generalist", description: "d" },
      to: { kind: "main" },
      replyTo: "msg_2",
    };
    expect(readAgentMessageAddressing(JSON.parse(JSON.stringify(addressing)))).toEqual(
      addressing as never,
    );
    expect(readAgentMessageAddressing({ from: { kind: "agent" }, to: { kind: "main" } })).toBe(
      null,
    );
    expect(readAgentMessageAddressing("main")).toBeNull();
  });
});

describe("replayed agent messages", () => {
  it("reads a delivery record with its addressing", () => {
    const message = inboxMessage({ replyTo: "msg_0" });
    const addressing = {
      from: { kind: "agent" as const, id: "worker-7", agentType: "generalist" },
      to: MAIN_PARTY,
      replyTo: "msg_0",
    };
    const record = {
      ...deliveryAttachment(inboxMessageNotification(message)),
      agentMessage: addressing,
    };

    expect(agentMessageFromAttachment(record)).toEqual({ addressing, body: message.message });
  });

  it("names the sender by id when a delivery was recorded without its addressing", () => {
    const message = inboxMessage({ replyTo: "msg_0" });
    expect(
      agentMessageFromAttachment(deliveryAttachment(inboxMessageNotification(message))),
    ).toEqual({
      addressing: { from: { kind: "agent", id: "worker-7" }, to: MAIN_PARTY, replyTo: "msg_0" },
      body: message.message,
    });
  });

  it("is not a message for any other notification", () => {
    expect(
      agentMessageFromAttachment(
        deliveryAttachment("<task-notification><summary>x</summary></task-notification>"),
      ),
    ).toBeNull();
  });

  it("reads a user record another conversation sent, and only such a record", () => {
    const addressing = { from: MAIN_PARTY, to: { kind: "agent" as const, id: "a1" } };
    const content = addressedMessageText({ message: "run the suite", from: "main" });
    expect(
      agentMessageFromUserRecord({
        type: "user_message",
        ts: "t",
        content,
        agentMessage: addressing,
      }),
    ).toEqual({ addressing, body: "run the suite" });
    expect(agentMessageFromUserRecord({ type: "user_message", ts: "t", content })).toBeNull();
  });
});

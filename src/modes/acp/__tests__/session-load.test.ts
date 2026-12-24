import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame } from "./protocol-peer.ts";
import { ID, itemsOf, opened, PIXEL_PNG, read, sessionUpdates } from "./session-history-fixture.ts";

afterEach(closeProtocolPeers);

function withoutMeta(update: Frame): Frame {
  const { _meta: _ignored, ...rest } = update;
  return rest;
}

/** What `session/load` sent for the fixture conversation before otherside updates existed. */
function previousLoadUpdates(cwd: string, version: 1 | 2): Frame[] {
  const note = join(cwd, "note.txt");
  const message = (id: string) => (version === 2 ? { messageId: id } : {});
  const text = (kind: string, value: string, id: string): Frame => ({
    sessionUpdate: kind,
    content: { type: "text", text: value },
    ...message(id),
  });
  const patchPath = JSON.stringify(`/${note.replace(/^\//, "")}`).slice(1, -1);
  // A name with a backslash in it is quoted, as the patch format has it.
  const shownPath = (side: string) =>
    note.includes("\\") ? `"${side}${patchPath}"` : `${side}${note}`;
  const firstTool = version === 1 ? "tool_call" : "tool_call_update";
  const diff =
    version === 1
      ? { type: "diff", path: note, oldText: "old\n", newText: "new\n" }
      : {
          type: "diff",
          changes: [{ operation: "modify", path: note, fileType: "text" }],
          patch: {
            format: "git_patch",
            text: `diff --git "a${patchPath}" "b${patchPath}"\n===================================================================\n--- ${shownPath("a")}\n+++ ${shownPath("b")}\n@@ -1,1 +1,1 @@\n-old\n+new\n`,
          },
        };
  return [
    text("user_message_chunk", "Please change the note", ID.ask),
    text("agent_thought_chunk", "The note needs one word changed.", ID.answer),
    text("agent_message_chunk", "I will change it.", ID.answer),
    {
      sessionUpdate: firstTool,
      toolCallId: "call-edit",
      kind: "edit",
      locations: [{ path: note }],
      title: "Edit",
      rawInput: { file_path: note, old_string: "old", new_string: "new" },
      status: "pending",
    },
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-edit",
      kind: "edit",
      locations: [{ path: note }],
      status: "completed",
      rawOutput: "The file was updated.",
      content: [
        { type: "content", content: { type: "text", text: "The file was updated." } },
        diff,
      ],
    },
    text("agent_message_chunk", "The provider is overloaded.", ID.error),
    text("user_message_chunk", "Ask a helper", ID.delegate),
    {
      sessionUpdate: firstTool,
      toolCallId: "call-agent",
      kind: "other",
      title: "Agent",
      rawInput: { description: "Helper", prompt: "Look around" },
      status: "pending",
    },
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-agent",
      kind: "other",
      status: "completed",
      rawOutput: "The helper finished.",
      content: [{ type: "content", content: { type: "text", text: "The helper finished." } }],
    },
    text("user_message_chunk", "See the picture", ID.picture),
    {
      sessionUpdate: "user_message_chunk",
      content: { type: "image", data: PIXEL_PNG, mimeType: "image/png" },
      ...message(ID.picture),
    },
    text("agent_message_chunk", "Done.", ID.closing),
  ];
}

describe("ACP session load on the history projection", () => {
  test("protocol 1 receives what it received before, with the error marked", async () => {
    const { peer, fixture } = await opened(1);
    peer.frames.length = 0;
    await peer.result("session/load", { sessionId: fixture.sessionId, cwd: peer.cwd });
    const updates = sessionUpdates(peer);
    expect(updates.map(withoutMeta)).toEqual(previousLoadUpdates(peer.cwd, 1));
    expect(updates.find((update) => isRecord(update._meta))?._meta).toEqual({
      "otherside/error": { error: "overloaded", status: 529 },
    });
  });

  test("protocol 2 receives what it received before, in order, plus the read's other items", async () => {
    const { peer, fixture } = await opened(2);
    peer.frames.length = 0;
    await peer.result("session/load", { sessionId: fixture.sessionId, cwd: peer.cwd });
    const updates = sessionUpdates(peer);
    const additions = new Set([
      "compaction_update",
      "_otherside/notice",
      "_otherside/queued_input",
      "_otherside/turn_end",
      "_otherside/subagent",
    ]);
    expect(
      updates.filter((update) => !additions.has(String(update.sessionUpdate))).map(withoutMeta),
    ).toEqual(previousLoadUpdates(peer.cwd, 2));
    const page = await read(peer, fixture.sessionId, { images: "inline" });
    expect(updates).toEqual(itemsOf(page).map((item) => item.update));
  });
});

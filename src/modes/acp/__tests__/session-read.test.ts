import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { projectSlug } from "@/kernel/std/fs/paths.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";
import {
  FixtureTranscript,
  ID,
  itemsOf,
  nextOf,
  opened,
  PIXEL_PNG,
  type ReadItem,
  read,
  SUBAGENT_ID,
  textOf,
  updatesOf,
} from "./session-history-fixture.ts";

afterEach(closeProtocolPeers);

describe("ACP session read", () => {
  test("advertises the read capability", async () => {
    const peer = new ProtocolPeer();
    const initialized = await peer.initialize(2);
    expect(initialized.capabilities).toMatchObject({ _meta: { "otherside/sessionRead": true } });
  });

  test("reads a tool call with its edit diff without opening the session", async () => {
    const { peer, fixture } = await opened();
    const page = await read(peer, fixture.sessionId);
    const [call, result] = updatesOf(page, "tool_call_update").filter(
      (update) => update.toolCallId === "call-edit",
    );
    expect(call).toMatchObject({ title: "Edit", kind: "edit", status: "pending" });
    expect(result).toMatchObject({ kind: "edit", status: "completed" });
    expect(JSON.stringify(result?.content)).toContain('"format":"git_patch"');
    expect(JSON.stringify(result?.content)).toContain("+new");
    expect(page).toMatchObject({ reset: false, end: true, before: null });
    const activity = await peer.request("_otherside/session_activity", {
      sessionId: fixture.sessionId,
    });
    expect(activity.error).toMatchObject({ code: -32602 });
  });

  test("reads thinking beside the reply it led to", async () => {
    const { peer, fixture } = await opened();
    const page = await read(peer, fixture.sessionId);
    const [thought] = updatesOf(page, "agent_thought_chunk");
    expect(thought).toMatchObject({ messageId: ID.answer });
    expect(textOf(thought ?? {})).toBe("The note needs one word changed.");
  });

  test("marks an API error with what failed", async () => {
    const { peer, fixture } = await opened();
    const error = updatesOf(await read(peer, fixture.sessionId), "agent_message_chunk").find(
      (update) => update.messageId === ID.error,
    );
    expect(textOf(error ?? {})).toBe("The provider is overloaded.");
    expect(error?._meta).toEqual({ "otherside/error": { error: "overloaded", status: 529 } });
  });

  test("shows where the user stopped a turn, and nothing else the transcript keeps for itself", async () => {
    const { peer, fixture } = await opened();
    const before = itemsOf(await read(peer, fixture.sessionId)).length;
    fixture.append([
      { type: "user_message", ts: "2026-11-21T00:00:01.000Z", content: "hidden", isMeta: true },
      {
        type: "user_message",
        ts: "2026-11-21T00:00:02.000Z",
        content: "[Request interrupted by user]\n",
        isMeta: true,
      },
      {
        type: "user_message",
        ts: "2026-11-21T00:00:03.000Z",
        content: "[Request interrupted by user for tool use]",
        isMeta: true,
      },
    ]);
    const after = itemsOf(await read(peer, fixture.sessionId));
    expect(after.slice(before).map((item) => item.update)).toEqual([
      { sessionUpdate: "_otherside/interrupted", during: "reply" },
      { sessionUpdate: "_otherside/interrupted", during: "tool" },
    ]);
  });

  test("reads the task list as it stood after each change", async () => {
    const { peer, fixture } = await opened();
    const before = itemsOf(await read(peer, fixture.sessionId)).length;
    fixture.append([
      {
        type: "task_plan",
        ts: "2026-11-21T00:00:04.000Z",
        tasks: [
          { subject: "Change the note", status: "completed" },
          { subject: "Change the title", status: "in_progress" },
        ],
      },
    ]);
    const after = itemsOf(await read(peer, fixture.sessionId));
    expect(after.slice(before).map((item) => item.update)).toEqual([
      {
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: fixture.sessionId,
          entries: [
            { content: "Change the note", status: "completed", priority: "medium" },
            { content: "Change the title", status: "in_progress", priority: "medium" },
          ],
        },
      },
    ]);
  });

  test("reads a compaction mark with its summary", async () => {
    const { peer, fixture } = await opened();
    const [compaction] = updatesOf(await read(peer, fixture.sessionId), "compaction_update");
    expect(compaction).toEqual({
      sessionUpdate: "compaction_update",
      compactionId: ID.compaction,
      status: "completed",
      summary: [{ type: "text", text: "Summary of the earlier conversation." }],
      _meta: { "otherside/compaction": { trigger: "manual", preTokens: 1234 } },
    });
  });

  test("reads notices, queued input and turn ends as otherside updates", async () => {
    const { peer, fixture } = await opened();
    const page = await read(peer, fixture.sessionId);
    expect(updatesOf(page, "_otherside/notice")).toEqual([
      {
        sessionUpdate: "_otherside/notice",
        notice: "turn",
        text: "Stopped at the output limit.",
        level: "warning",
      },
    ]);
    expect(updatesOf(page, "_otherside/queued_input")).toEqual([
      {
        sessionUpdate: "_otherside/queued_input",
        state: "queued",
        text: "A queued follow-up",
        queueId: "queue-1",
      },
    ]);
    expect(updatesOf(page, "_otherside/turn_end")).toEqual([
      { sessionUpdate: "_otherside/turn_end", durationMs: 4200 },
    ]);
  });

  test("points at a subagent and reads its transcript by agent id", async () => {
    const { peer, fixture } = await opened();
    const main = await read(peer, fixture.sessionId);
    expect(updatesOf(main, "_otherside/subagent")).toEqual([
      {
        sessionUpdate: "_otherside/subagent",
        agentId: SUBAGENT_ID,
        toolCallId: "call-agent",
        agentType: "general-purpose",
        provider: "fixture-provider",
        model: "fixture-model",
        description: "Helper",
      },
    ]);
    expect(main.session).toMatchObject({
      subagents: [
        { agentId: SUBAGENT_ID, parentToolCallId: "call-agent", agentType: "general-purpose" },
      ],
    });
    const agent = await read(peer, fixture.sessionId, { agentId: SUBAGENT_ID });
    expect(itemsOf(agent).map((item) => [item.update.sessionUpdate, textOf(item.update)])).toEqual([
      ["user_message_chunk", "Look around"],
      ["agent_message_chunk", "The helper looked around."],
    ]);
    expect(agent.session).toMatchObject({ agentId: SUBAGENT_ID, cwd: peer.cwd });
    const missing = await peer.request("_otherside/session_read", {
      sessionId: fixture.sessionId,
      agentId: "absent-agent",
    });
    expect(missing.error).toMatchObject({ code: -32602 });
  });

  test("omits image data unless asked to inline it", async () => {
    const { peer, fixture } = await opened();
    const image = (page: Frame) =>
      updatesOf(page, "user_message_chunk").find(
        (update) => isRecord(update.content) && update.content.type === "image",
      );
    expect(image(await read(peer, fixture.sessionId))).toMatchObject({
      content: { type: "image", data: "", mimeType: "image/png" },
      _meta: { "otherside/imageOmitted": { bytes: PIXEL_PNG.length } },
    });
    expect(image(await read(peer, fixture.sessionId, { images: "inline" }))).toMatchObject({
      content: { type: "image", data: PIXEL_PNG, mimeType: "image/png" },
    });
  });

  test("keeps item ids stable across reads and pages", async () => {
    const { peer, fixture } = await opened();
    const whole = itemsOf(await read(peer, fixture.sessionId));
    expect(itemsOf(await read(peer, fixture.sessionId)).map((item) => item.id)).toEqual(
      whole.map((item) => item.id),
    );
    expect(new Set(whole.map((item) => item.id)).size).toBe(whole.length);
    const paged: ReadItem[] = [];
    let page = await read(peer, fixture.sessionId, { limit: 3 });
    paged.push(...itemsOf(page));
    while (page.end !== true) {
      page = await read(peer, fixture.sessionId, { limit: 3, after: nextOf(page) });
      expect(page.reset).toBe(false);
      paged.push(...itemsOf(page));
    }
    expect(paged.map((item) => item.id)).toEqual(whole.map((item) => item.id));
    expect(whole.find((item) => item.update.messageId === ID.ask)?.id).toBe(`${ID.ask}:0`);
  });

  test("pages backwards from the end in whole records", async () => {
    const { peer, fixture } = await opened();
    const whole = itemsOf(await read(peer, fixture.sessionId)).map((item) => item.id);
    const tail = await read(peer, fixture.sessionId, {
      before: { bytes: Number.MAX_SAFE_INTEGER },
      limit: 2,
    });
    expect(tail.end).toBe(true);
    const tailIds = itemsOf(tail).map((item) => item.id);
    expect(tailIds).toEqual(whole.slice(-3));
    if (!isRecord(tail.before)) throw new Error("Missing earlier page");
    const earlier = await read(peer, fixture.sessionId, { before: tail.before, limit: 2 });
    const earlierIds = itemsOf(earlier).map((item) => item.id);
    expect([...earlierIds, ...tailIds]).toEqual(whole.slice(-(earlierIds.length + 3)));
    expect(nextOf(earlier).bytes).toBe(tail.before.bytes);
    expect(earlier.end).toBe(false);
  });

  test("outlines the conversation by its user messages and compactions", async () => {
    const { peer, fixture } = await opened();
    const outline = await read(peer, fixture.sessionId, { outline: true });
    expect(
      itemsOf(outline).map((item) => textOf(item.update) ?? item.update.sessionUpdate),
    ).toEqual(["Please change the note", "compaction_update", "Ask a helper", "See the picture"]);
  });

  test("follows what another process appends", async () => {
    const { peer, fixture } = await opened();
    const first = await read(peer, fixture.sessionId);
    const followUp = await read(peer, fixture.sessionId, { after: nextOf(first) });
    expect(followUp).toMatchObject({ reset: false, items: [], end: true });
    fixture.append([
      {
        type: "assistant_message",
        ts: "2026-01-02T03:05:00.000Z",
        uuid: "00000000-0000-4000-8000-0000000000f1",
        content: "Written by the terminal.",
      },
    ]);
    fixture.appendRaw('{"type":"assistant","uuid":"partial');
    const grown = await read(peer, fixture.sessionId, { after: nextOf(followUp) });
    expect(grown.reset).toBe(false);
    expect(itemsOf(grown).map((item) => textOf(item.update))).toEqual(["Written by the terminal."]);
    expect(nextOf(grown).bytes).toBeLessThan(fixture.size());
    expect(grown.end).toBe(true);
  });

  test("answers reset after a rewind cuts the transcript under the read position", async () => {
    const { peer, fixture } = await opened();
    const first = await read(peer, fixture.sessionId);
    const contents = await Bun.file(fixture.path).text();
    fixture.truncate(Buffer.byteLength(contents.slice(0, contents.indexOf(ID.delegate))));
    const cut = await Bun.file(fixture.path).text();
    fixture.truncate(Buffer.byteLength(cut.slice(0, cut.lastIndexOf("\n") + 1)));
    fixture.append([
      {
        type: "user_message",
        ts: "2026-01-02T03:06:00.000Z",
        uuid: "00000000-0000-4000-8000-0000000000f2",
        content:
          "A different question after the rewind, long enough to pass the old position ".repeat(40),
      },
    ]);
    const after = await read(peer, fixture.sessionId, { after: nextOf(first) });
    expect(after.reset).toBe(true);
    const texts = itemsOf(after).map((item) => textOf(item.update));
    expect(texts).toContain("Please change the note");
    expect(texts).not.toContain("Ask a helper");
    expect(String(texts.at(-1))).toStartWith("A different question after the rewind");
  });

  test("names the folder a session that changed directory continues in", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize(2);
    const started = await FixtureTranscript.create(peer);
    const project = join(realpathSync(peer.root), "project");
    mkdirSync(project);
    // What /cd does: the transcript moves under the new folder, and later lines name it.
    const moved = join(
      peer.root,
      "config/projects",
      projectSlug(project),
      `${started.sessionId}.jsonl`,
    );
    mkdirSync(dirname(moved), { recursive: true });
    renameSync(started.path, moved);
    new FixtureTranscript(moved, { sessionId: started.sessionId, cwd: project }).append([
      { type: "user_message", ts: "2026-01-02T03:07:00.000Z", content: "Asked after moving" },
    ]);

    const page = await read(peer, started.sessionId);
    const listed = await peer.result("session/list", { cwd: project });

    expect(page.session).toMatchObject({ cwd: started.stamp.cwd, resumeCwd: project });
    expect(listed.sessions).toMatchObject([
      { sessionId: started.sessionId, _meta: { "otherside/session": { directory: project } } },
    ]);
  });

  test("reopening a session that moved, from the folder it began in, keeps one transcript there", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize(2);
    const started = await FixtureTranscript.create(peer);
    const project = join(realpathSync(peer.root), "project");
    mkdirSync(project);
    const moved = join(
      peer.root,
      "config/projects",
      projectSlug(project),
      `${started.sessionId}.jsonl`,
    );
    mkdirSync(dirname(moved), { recursive: true });
    renameSync(started.path, moved);
    new FixtureTranscript(moved, { sessionId: started.sessionId, cwd: project }).append([
      { type: "user_message", ts: "2026-01-02T03:07:00.000Z", content: "Asked after moving" },
    ]);

    await peer.result("session/load", { sessionId: started.sessionId, cwd: peer.cwd });

    expect(existsSync(moved)).toBe(false);
    expect(await Bun.file(started.path).text()).toContain("Asked after moving");
  });

  test("rejects a read position paired with a backward one", async () => {
    const { peer, fixture } = await opened();
    const refused = await peer.request("_otherside/session_read", {
      sessionId: fixture.sessionId,
      after: { bytes: 0, seam: "" },
      before: { bytes: 10 },
    });
    expect(refused.error).toMatchObject({ code: -32602 });
  });
});

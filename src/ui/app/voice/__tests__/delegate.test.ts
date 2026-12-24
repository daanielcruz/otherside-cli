import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import type { SessionRecord } from "@/engine/session/index.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { APPROVAL_NOTICE_DELAY_MS } from "@/engine/voice/approval-notice.ts";
import type { WorkReply } from "@/engine/voice/conversation/contract.ts";
import { WORK_CANCELLED } from "@/engine/voice/spoken-work.ts";
import { answer as answerPermission, ask, peek } from "@/kernel/channels/permission.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import { resetShellSnapshotForTests } from "@/kernel/storage/shell-snapshot.ts";
import { queueActions } from "@/store/queue-store/index.ts";
import { sessionTitleActions } from "@/store/session-title/index.ts";
import { requestBackgroundResumeRef } from "@/store/turn-run/index.ts";
import { createSessionDelegate } from "@/ui/app/voice/delegate.ts";
import { type FirstTool, spokenSession } from "./spoken-session-fixture.ts";

beforeAll(() => {
  registerAllProviders();
  registerAllBuiltins();
});

const NEVER_CANCELLED = new AbortController().signal;
/** The request's own words, not the voice reminder the turn reads before them. */
const isSpokenWords = (record: SessionRecord): boolean =>
  record.type === "user_message" && record.fromVoice === true;
const APPROVAL_PREFIX = "Only the app, and no spoken word, can settle what the work waits for: ";

describe("work a voice model hands to the session", () => {
  const provider = providers.get("anthropic");
  let root = "";
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    requestBackgroundResumeRef.current = () => {};
    root = mkdtempSync(join(tmpdir(), "voice-delegate-"));
    savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    sessionTitleActions.setAttempted(true);
  });

  afterEach(() => {
    queueActions.clear();
    providers.register(provider);
    sessionTitleActions.setAttempted(false);
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    resetShellSnapshotForTests();
    removeScratch(root);
  });

  const setup = (tool?: FirstTool) => spokenSession(root, tool);

  async function until(condition: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`${what} did not happen in time`);
      await Bun.sleep(5);
    }
  }

  it("runs the request as an ordinary user turn marked as spoken and returns its answer", async () => {
    const { session, requests, delegate } = setup();
    const marker = join(root, "spoken-shell-line").replaceAll("\\", "/");
    const text = `!touch ${marker}`;
    const replies: WorkReply[] = [];

    await delegate.run(
      { id: "item_placeholder_work", text },
      (reply) => replies.push(reply),
      NEVER_CANCELLED,
    );

    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain(text);
    expect(existsSync(marker)).toBe(false);
    expect(session.records.find(isSpokenWords)).toMatchObject({
      content: text,
      fromVoice: true,
    });
    expect(replies).toEqual([
      { kind: "step", step: { kind: "accepted" } },
      { kind: "step", step: { kind: "composing" } },
      { kind: "step", step: { kind: "message", text: "placeholder answer 1", tools: [] } },
      { kind: "final", text: "placeholder answer 1" },
    ]);
  });

  it("hands the user's recorded words to the turn and keeps them out of the record and the conversation", async () => {
    const { session, requests, conversationAtRequest, submit } = setup();
    const recording = Buffer.from("placeholder recording of spoken words");
    const encoded = recording.toString("base64");
    const text = "List the files of the sample folder.";
    const submitted: Array<readonly ContentBlock[] | undefined> = [];
    const listening = createSessionDelegate({
      session,
      isIdle: () => true,
      submit: (prompt) => {
        submitted.push(prompt.turnOptions?.blocks);
        return submit(prompt);
      },
    });

    await listening.run(
      {
        id: "item_placeholder_spoken",
        text,
        speech: [{ mediaType: "audio/wav", data: recording, durationSeconds: 2.5 }],
      },
      () => {},
      NEVER_CANCELLED,
    );

    expect(submitted[0]).toEqual([
      { type: "text", text },
      {
        type: "audio",
        source: { type: "base64", media_type: "audio/wav", data: encoded },
        durationSeconds: 2.5,
      },
    ]);
    // The recording is with the turn while its request is built.
    expect(conversationAtRequest[0]).toContain(encoded);
    // This route's model does not listen: the request carries the words and no recording.
    expect(requests[0]).toContain(text);
    expect(requests[0]).not.toContain(encoded);
    const record = session.records.find(isSpokenWords);
    expect(record).toMatchObject({ content: text, fromVoice: true, speechAttached: true });
    expect(JSON.stringify(session.records)).not.toContain(encoded);
    expect(JSON.stringify(session.messages)).not.toContain(encoded);
    expect(JSON.stringify(session.messages)).toContain(text);
  });

  it("stops the turn of a cancelled request and closes it as cancelled", async () => {
    const { requests, delegateWith, holdNextReply, release, guard } = setup();
    const replies: WorkReply[] = [];
    const cancel = new AbortController();
    let stops = 0;
    const stoppable = delegateWith({
      stop: () => {
        stops += 1;
        guard.abort();
        release();
      },
    });
    holdNextReply();
    const running = stoppable.run(
      { id: "item_placeholder_cancelled", text: "Count the files." },
      (reply) => replies.push(reply),
      cancel.signal,
    );
    await until(() => guard.active && requests.length === 1, "the turn");
    cancel.abort();
    await running;
    expect(stops).toBe(1);
    expect(replies.at(-1)).toEqual({ kind: "final", text: WORK_CANCELLED, failed: true });
  });

  it("never starts a turn for a request cancelled while it waited its place", async () => {
    const { requests, delegate, holdNextReply, release, guard } = setup();
    const cancel = new AbortController();
    const second: WorkReply[] = [];
    holdNextReply();
    const first = delegate.run(
      { id: "item_placeholder_first", text: "Run the tests." },
      () => {},
      NEVER_CANCELLED,
    );
    await until(() => guard.active && requests.length === 1, "the first turn");
    const waiting = delegate.run(
      { id: "item_placeholder_second", text: "Then format." },
      (reply) => second.push(reply),
      cancel.signal,
    );
    cancel.abort();
    release();
    await first;
    await waiting;
    expect(requests).toHaveLength(1);
    expect(second.at(-1)).toEqual({ kind: "final", text: WORK_CANCELLED, failed: true });
  });

  it("tells the voice model a permission waits on screen, and speech never answers it", async () => {
    const { requests, delegate, holdNextReply, release, guard, clock } = setup();
    const first: WorkReply[] = [];
    const second: WorkReply[] = [];
    holdNextReply();
    const running = delegate.run(
      { id: "item_placeholder_one", text: "Run the tests." },
      (reply) => first.push(reply),
      NEVER_CANCELLED,
    );
    await until(() => guard.active && requests.length === 1, "the first turn");
    const decision = ask({ toolName: "Bash", argsPreview: "placeholder command", rule: null });
    clock.advance(APPROVAL_NOTICE_DELAY_MS);
    expect(first.filter((reply) => reply.kind === "progress")).toEqual([
      {
        kind: "progress",
        text: `${APPROVAL_PREFIX}an approval to run a command (placeholder command).`,
      },
    ]);

    const spokenYes = delegate.run(
      { id: "item_placeholder_two", text: "Yes, allow it." },
      (reply) => second.push(reply),
      NEVER_CANCELLED,
    );
    await Bun.sleep(150);
    expect(peek()).not.toBeNull();
    expect(requests).toHaveLength(1);

    const pending = peek();
    if (pending === null) throw new Error("the permission request closed");
    answerPermission(pending.id, { decision: "deny", updates: [] });
    expect((await decision).decision).toBe("deny");
    release();
    await running;
    await spokenYes;
    expect(first.at(-1)).toEqual({ kind: "final", text: "placeholder answer 1" });
    expect(second).toEqual([
      { kind: "step", step: { kind: "accepted" } },
      { kind: "step", step: { kind: "composing" } },
      { kind: "step", step: { kind: "message", text: "placeholder answer 2", tools: [] } },
      { kind: "final", text: "placeholder answer 2" },
    ]);
    expect(requests[1]).toContain("Yes, allow it.");
  });
  for (const work of [
    {
      what: "a shell command",
      request: "Run the placeholder check.",
      tool: (dir: string) => ({
        name: "Bash",
        input: { command: `printf ran > ${JSON.stringify(join(dir, "spoken-check.txt"))}` },
      }),
      file: "spoken-check.txt",
      content: "ran",
    },
    {
      what: "a file edit",
      request: "Write a placeholder note.",
      tool: (dir: string) => ({
        name: "Write",
        input: { file_path: join(dir, "spoken.txt"), content: "placeholder\n" },
      }),
      file: "spoken.txt",
      content: "placeholder\n",
    },
  ]) {
    it(`runs ${work.what} asked aloud once it is allowed on screen, never by speech, and tells the voice`, async () => {
      const { session, requests, delegate, clock } = setup(work.tool(root));
      const replies: WorkReply[] = [];
      const running = delegate.run(
        { id: "item_placeholder_tool", text: work.request },
        (reply) => replies.push(reply),
        NEVER_CANCELLED,
      );
      await until(() => peek() !== null, "the permission on screen");
      clock.advance(APPROVAL_NOTICE_DELAY_MS);
      const told = replies.flatMap((reply) => (reply.kind === "progress" ? [reply.text] : []));
      expect(told).toHaveLength(1);
      expect(told[0]?.startsWith(APPROVAL_PREFIX)).toBe(true);
      const spokenYes = delegate.run(
        { id: "item_placeholder_yes", text: "Yes, allow it." },
        () => {},
        NEVER_CANCELLED,
      );
      await Bun.sleep(150);
      expect(existsSync(join(root, work.file))).toBe(false);
      expect(requests).toHaveLength(1);

      const pending = peek();
      if (pending === null) throw new Error("the permission request closed");
      answerPermission(pending.id, { decision: "allow", updates: [] });
      await running;
      await spokenYes;
      expect(readFileSync(join(root, work.file), "utf8")).toBe(work.content);
      expect(replies).toContainEqual({
        kind: "step",
        step: expect.objectContaining({ kind: "tool", name: work.tool(root).name, done: true }),
      });
      expect(replies.at(-1)).toEqual({ kind: "final", text: "placeholder answer 2" });
      expect(session.records.find(isSpokenWords)).toMatchObject({
        content: work.request,
        fromVoice: true,
      });
      expect(session.records.some((record) => record.type === "tool_result")).toBe(true);
    });
  }
});

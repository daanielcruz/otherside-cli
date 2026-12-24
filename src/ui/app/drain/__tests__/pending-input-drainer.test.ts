import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { queuedInputBlocks } from "@/engine/queue/runtime/turn-prompts.ts";
import { appendRecords, loadSessionForResume, type SessionRecord } from "@/engine/session/index.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { sanitizeMessages } from "@/engine/translator/sanitize.ts";
import { promptSubmitContextBlock } from "@/harness/reminders/prompt-submit-context.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import { getQueueMessages, queueActions } from "@/store/index.ts";
import { createPromptHookGate } from "@/ui/app/dispatch/prompt-hook-gate.ts";
import {
  activeDeliveryFixture,
  passingPromptHookGate,
  readFixtureScreening,
} from "@/ui/app/drain/__tests__/active-delivery-fixture.ts";
import { createPendingInputDrainer } from "@/ui/app/drain/pending-input-drainer.ts";

let fixture: ReturnType<typeof activeDeliveryFixture>;

beforeEach(() => {
  fixture = activeDeliveryFixture("pending-input-drainer");
});

afterEach(() => {
  queueActions.clear();
  fixture.dispose();
});

function deliveredIds(records: readonly SessionRecord[]): (string | undefined)[] {
  return records.flatMap((record) => (record.type === "user_message" ? [record.queueId] : []));
}

function framed(text: string): string {
  return `The user sent a new message while you were working:\n${text}\n\nThis is how otherside surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.`;
}

describe("createPendingInputDrainer", () => {
  for (const change of ["permission mode", "hook config"]) {
    for (const stage of ["reply settlement", "hook screening", "delivery write"]) {
      it(`rejects an approval when ${change} changes during ${stage}`, async () => {
        let fresh = { hooks: '[{"command":"old"}]', permissionMode: "plan" };
        queueActions.push({
          id: "old",
          text: "old",
          expanded: "old",
          screening: {
            state: "passed",
            under: { ...fresh },
            additionalContext: ["OLD_CONTEXT"],
          },
        });
        if (stage === "hook screening")
          queueActions.push({ id: "remote", text: "remote", expanded: "remote" });
        const barrier = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        const releaseWrite = stage === "delivery write" ? fixture.holdWrites() : () => {};
        const pending = createPendingInputDrainer({
          readScreening: () => fresh,
          promptHookGate: async (_text, run) => {
            entered.resolve();
            await barrier.promise;
            await run([]);
            return true;
          },
        })({
          ...fixture.delivery,
          settleLiveReply: async () => {
            if (stage === "reply settlement") {
              entered.resolve();
              await barrier.promise;
            }
          },
        });
        if (stage === "delivery write") await new Promise<void>((resolve) => setImmediate(resolve));
        else await entered.promise;
        fresh =
          change === "permission mode"
            ? { ...fresh, permissionMode: "default" }
            : { ...fresh, hooks: "[]" };
        barrier.resolve();
        releaseWrite();
        expect(await pending).toEqual([]);
        await fixture.settledWrites();
        expect(getQueueMessages().map((entry) => entry.id)).toContain("old");
        expect(fixture.delivery.session.records).toEqual([]);
      });
    }
  }
  it("frames each mid-turn prompt after the tool result and replays identical bytes from disk", async () => {
    const { session } = fixture.delivery;
    await appendRecords(session, [
      {
        type: "tool_call",
        ts: "2026-01-01T00:00:00Z",
        call_id: "tool-1",
        tool_name: "Read",
        args: {},
      },
      {
        type: "tool_result",
        ts: "2026-01-01T00:00:01Z",
        call_id: "tool-1",
        result: "fixture result",
        is_error: false,
      },
    ]);
    for (const text of ["m one", "m two"]) queueActions.push({ id: text, text, expanded: text });
    const drained = await createPendingInputDrainer({
      promptHookGate: passingPromptHookGate,
      readScreening: readFixtureScreening,
    })(fixture.delivery);
    const expected: ContentBlock[] = [
      { type: "tool_result" as const, tool_use_id: "tool-1", content: "fixture result" },
      { type: "text" as const, text: `${framed("m one")}\n` },
      { type: "text" as const, text: framed("m two") },
    ];
    expect(queuedInputBlocks(drained)).toEqual(expected.slice(1));
    const loaded = await loadSessionForResume(session.id, session.cwd);
    const replay = sanitizeMessages(sessionRecordsToMessages(loaded.records));
    expect(replay.at(-1)?.content).toEqual(expected);
    expect(
      loaded.records
        .filter((record) => record.type === "user_message")
        .map((record) => record.content),
    ).toEqual(["m one", "m two"]);
  });

  it("keeps each image after its wrapper and hook context after that prompt on live and resumed input", async () => {
    const image = {
      type: "image" as const,
      source: { type: "base64" as const, media_type: "image/png" as const, data: "ZmFrZQ==" },
    };
    queueActions.push({
      id: "first",
      text: "first",
      expanded: "first",
      blocks: [{ type: "text", text: "first" }, image],
      screening: {
        state: "passed",
        under: readFixtureScreening(),
        additionalContext: ["ctx one", "ctx two"],
      },
    });
    queueActions.push({ id: "second", text: "second", expanded: "second" });
    const drained = await createPendingInputDrainer({
      promptHookGate: passingPromptHookGate,
      readScreening: readFixtureScreening,
    })(fixture.delivery);
    const expected: ContentBlock[] = [
      { type: "text", text: framed("first") },
      image,
      promptSubmitContextBlock(["ctx one", "ctx two"]),
      { type: "text", text: framed("second") },
    ];
    expect(queuedInputBlocks(drained)).toEqual(expected);
    const { session } = fixture.delivery;
    const loaded = await loadSessionForResume(session.id, session.cwd);
    const replay = sanitizeMessages(sessionRecordsToMessages(loaded.records)).map(
      ({ role, content }) => ({ role, content }),
    );
    expect(replay).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: framed("first") },
          image,
          { type: "text", text: framed("second") },
        ],
      },
      {
        role: "system",
        content: [
          {
            type: "text",
            text: "UserPromptSubmit hook additional context: ctx one\nctx two",
            reminder_type: "prompt_submit_context",
          },
        ],
      },
    ]);
    expect(replay).toEqual(
      sanitizeMessages([{ role: "user", content: queuedInputBlocks(drained) }]),
    );
  });
  it("returns an empty list for an empty queue", async () => {
    expect(
      await createPendingInputDrainer({
        promptHookGate: passingPromptHookGate,
        readScreening: readFixtureScreening,
      })(fixture.delivery),
    ).toEqual([]);
    expect(fixture.delivery.session.records).toEqual([]);
  });

  it("drains plain messages (synthesizing text blocks) and retains slash entries in the queue", async () => {
    queueActions.push({ id: "m1", text: "hi", expanded: "hi" });
    queueActions.push({ id: "s1", text: "/help", expanded: "/help" });
    const drained = await createPendingInputDrainer({
      promptHookGate: passingPromptHookGate,
      readScreening: readFixtureScreening,
    })(fixture.delivery);
    expect(drained).toHaveLength(1);
    expect(drained[0]?.text).toBe("hi");
    expect(drained[0]?.blocks).toEqual([{ type: "text", text: "hi" }]);
    expect(getQueueMessages().map((q) => q.expanded)).toEqual(["/help"]);
  });

  it("takes a message queued behind a slash entry, which waits for the turn to end", async () => {
    queueActions.push({ id: "command", text: "/help", expanded: "/help" });
    queueActions.push({ id: "later", text: "later", expanded: "later" });
    const drained = await createPendingInputDrainer({
      promptHookGate: passingPromptHookGate,
      readScreening: readFixtureScreening,
    })(fixture.delivery);
    expect(drained.map((message) => message.text)).toEqual(["later"]);
    expect(getQueueMessages().map((q) => q.id)).toEqual(["command"]);
    expect(deliveredIds(fixture.delivery.session.records)).toEqual(["later"]);
  });

  it("holds a prompt whose hooks still run, and every prompt behind it", async () => {
    queueActions.push({ id: "first", text: "first", expanded: "first" });
    queueActions.push({
      id: "screening",
      text: "screening",
      expanded: "screening",
      screening: { state: "pending" },
    });
    queueActions.push({ id: "/help", text: "/help", expanded: "/help" });
    queueActions.push({ id: "behind", text: "behind", expanded: "behind" });
    const drained = await createPendingInputDrainer({
      promptHookGate: passingPromptHookGate,
      readScreening: readFixtureScreening,
    })(fixture.delivery);
    expect(drained.map((message) => message.text)).toEqual(["first"]);
    expect(getQueueMessages().map((q) => q.id)).toEqual(["screening", "/help", "behind"]);
  });

  it("holds a prompt whose Enter-time answer went stale, and every prompt behind it", async () => {
    const under = { hooks: '[{"command":"old"}]', permissionMode: "default" };
    queueActions.push({
      id: "stale",
      text: "stale",
      expanded: "stale",
      screening: { state: "passed", additionalContext: [], under },
    });
    queueActions.push({ id: "behind", text: "behind", expanded: "behind" });
    const drained = await createPendingInputDrainer({
      promptHookGate: passingPromptHookGate,
      readScreening: readFixtureScreening,
    })(fixture.delivery);
    expect(drained).toEqual([]);
    expect(getQueueMessages().map((q) => q.id)).toEqual(["stale", "behind"]);
  });

  it("delivers a prompt with the context its hooks gave at Enter, without running them again", async () => {
    queueActions.push({
      id: "screened",
      text: "screened",
      expanded: "screened",
      screening: {
        state: "passed",
        additionalContext: ["context from Enter"],
        under: readFixtureScreening(),
      },
    });
    const screenedAgain: string[] = [];
    const drained = await createPendingInputDrainer({
      readScreening: readFixtureScreening,
      promptHookGate: async (text, run) => {
        screenedAgain.push(text);
        await run(["context from the drain"]);
        return true;
      },
    })(fixture.delivery);
    expect(screenedAgain).toEqual([]);
    expect(drained[0]?.hookContext).toEqual(["context from Enter"]);
    expect(queuedInputBlocks(drained)).toEqual([
      { type: "text", text: framed("screened") },
      promptSubmitContextBlock(["context from Enter"]),
    ]);
  });

  it("preserves caller-provided blocks", async () => {
    queueActions.push({
      id: "m1",
      text: "x",
      expanded: "x",
      blocks: [{ type: "text", text: "custom" }],
    });
    const drained = await createPendingInputDrainer({
      promptHookGate: passingPromptHookGate,
      readScreening: readFixtureScreening,
    })(fixture.delivery);
    expect(drained[0]?.blocks).toEqual([{ type: "text", text: "custom" }]);
  });

  it("records each delivered prompt after the settled reply and anchors it to that record", async () => {
    queueActions.push({ id: "first", text: "first", expanded: "first" });
    queueActions.push({ id: "second", text: "second", expanded: "second" });
    const { session } = fixture.delivery;
    const drained = await createPendingInputDrainer({
      promptHookGate: passingPromptHookGate,
      readScreening: readFixtureScreening,
    })({
      ...fixture.delivery,
      settleLiveReply: async () => {
        expect(getQueueMessages()).toHaveLength(2);
        session.pushRecord({ type: "assistant_message", ts: "2026-01-01T00:00:00Z", content: "" });
      },
    });
    expect(session.records.map((record) => record.type)).toEqual([
      "assistant_message",
      "user_message",
      "user_message",
    ]);
    expect(deliveredIds(session.records)).toEqual(["first", "second"]);
    expect(drained.map((message) => message.recordUuid)).toEqual(
      session.records.flatMap((record) => (record.type === "user_message" ? [record.uuid] : [])),
    );
    expect(getQueueMessages()).toEqual([]);
  });

  it("records queue identity and attachments once for each delivered prompt", async () => {
    const image = {
      type: "image" as const,
      source: { type: "base64" as const, media_type: "image/png" as const, data: "ZmFrZQ==" },
    };
    queueActions.push({
      id: "local-queue-id",
      text: "fixture",
      expanded: "fixture",
      blocks: [{ type: "text", text: "fixture" }, image],
      remotePayload: { queueId: "remote-id", attachments: [{ name: "fixture.png" }] },
    });
    await createPendingInputDrainer({
      promptHookGate: passingPromptHookGate,
      readScreening: readFixtureScreening,
    })(fixture.delivery);
    const records = fixture.delivery.session.records.filter(
      (record) => record.type === "user_message",
    );
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      queueId: "local-queue-id",
      inlineImages: [image],
      attachments: [{ name: "fixture.png" }],
      isRemote: true,
    });
  });

  it("leaves the selection queued and unrecorded when the turn is cancelled during the write", async () => {
    queueActions.push({ id: "first", text: "first", expanded: "first" });
    let current = true;
    const release = fixture.holdWrites();
    const pending = createPendingInputDrainer({
      promptHookGate: passingPromptHookGate,
      readScreening: readFixtureScreening,
    })({
      ...fixture.delivery,
      isCurrent: () => current,
    });
    current = false;
    release();
    expect(await pending).toEqual([]);
    await fixture.settledWrites();
    expect(getQueueMessages().map((q) => q.id)).toEqual(["first"]);
    expect(fixture.delivery.session.records).toEqual([]);
  });

  it("delivers nothing the user took back while the write was held", async () => {
    queueActions.push({ id: "first", text: "first", expanded: "first" });
    queueActions.push({ id: "second", text: "second", expanded: "second" });
    const release = fixture.holdWrites();
    const pending = createPendingInputDrainer({
      promptHookGate: passingPromptHookGate,
      readScreening: readFixtureScreening,
    })(fixture.delivery);
    queueActions.removeById("second");
    queueActions.push({ id: "later", text: "later", expanded: "later" });
    release();
    expect(await pending).toEqual([]);
    await fixture.settledWrites();
    expect(getQueueMessages().map((q) => q.id)).toEqual(["first", "later"]);
    expect(deliveredIds(fixture.delivery.session.records)).toEqual([]);
  });

  it("fires the UserPromptSubmit hooks of a prompt the running turn takes in", async () => {
    queueActions.push({ id: "queued", text: "queued prompt", expanded: "queued prompt" });
    const config = {
      hooks: {
        userPromptSubmit: [
          { matcher: "", command: `printf '%s' '{"additionalContext":"ctx-from-hook"}'` },
        ],
      },
    } as UserConfig;
    const promptHookGate = createPromptHookGate({
      currentConfig: () => config,
      setTranscript: () => {},
    });
    const drained = await createPendingInputDrainer({
      promptHookGate,
      readScreening: readFixtureScreening,
    })(fixture.delivery);
    expect(drained[0]?.hookContext).toEqual(["ctx-from-hook"]);
    expect(queuedInputBlocks(drained)).toEqual([
      { type: "text", text: framed("queued prompt") },
      promptSubmitContextBlock(["ctx-from-hook"]),
    ]);
    expect(getQueueMessages()).toEqual([]);
  });

  it("screens each prompt on its own text, in queue order", async () => {
    for (const id of ["first", "second"]) queueActions.push({ id, text: id, expanded: id });
    const screened: string[] = [];
    const drained = await createPendingInputDrainer({
      readScreening: readFixtureScreening,
      promptHookGate: async (text, run) => {
        screened.push(text);
        await run([`context for ${text}`]);
        return true;
      },
    })(fixture.delivery);
    expect(screened).toEqual(["first", "second"]);
    expect(drained.map((message) => message.hookContext)).toEqual([
      ["context for first"],
      ["context for second"],
    ]);
    const contents = fixture.delivery.session.records.flatMap((record) =>
      record.type === "user_message" ? [record.content] : [],
    );
    expect(contents).toEqual(["first", "second"]);
  });

  it("drops a prompt its hooks block and withdraws it, delivering the others", async () => {
    for (const id of ["first", "blocked", "third"]) {
      queueActions.push({ id, text: id, expanded: id });
    }
    const drained = await createPendingInputDrainer({
      readScreening: readFixtureScreening,
      promptHookGate: async (text, run) => {
        if (text === "blocked") return false;
        await run([]);
        return true;
      },
    })(fixture.delivery);
    expect(drained.map((message) => message.text)).toEqual(["first", "third"]);
    expect(getQueueMessages()).toEqual([]);
    expect(deliveredIds(fixture.delivery.session.records)).toEqual(["first", "third"]);
    const withdrawn = fixture.delivery.session.records.flatMap((record) =>
      record.type === "injection_dequeued" ? [record.queueId] : [],
    );
    expect(withdrawn).toEqual(["blocked"]);
  });

  it("leaves the selection queued when the turn is cancelled while its hooks run", async () => {
    queueActions.push({ id: "first", text: "first", expanded: "first" });
    let current = true;
    const drained = await createPendingInputDrainer({
      readScreening: readFixtureScreening,
      promptHookGate: async (_text, run) => {
        current = false;
        await run([]);
        return true;
      },
    })({ ...fixture.delivery, isCurrent: () => current });
    expect(drained).toEqual([]);
    expect(getQueueMessages().map((q) => q.id)).toEqual(["first"]);
    expect(fixture.delivery.session.records).toEqual([]);
  });
});

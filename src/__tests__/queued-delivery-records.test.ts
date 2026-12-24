import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { Session } from "@/engine/session/record/state.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { SessionPromptHooks } from "@/modes/acp/turn/prompt-hooks.ts";
import { ConversationRecords } from "@/modes/acp/turn/records.ts";
import { TurnSteering } from "@/modes/acp/turn/steering.ts";
import { queueActions } from "@/store/index.ts";
import { makeSessionDeps } from "@/ui/app/dispatch/__tests__/dispatch-deps-fixture.ts";
import { createRunSubmittedTurn } from "@/ui/app/dispatch/submitted-turn.ts";
import {
  activeDeliveryFixture,
  passingPromptHookGate,
  readFixtureScreening,
} from "@/ui/app/drain/__tests__/active-delivery-fixture.ts";
import { createPendingInputDrainer } from "@/ui/app/drain/pending-input-drainer.ts";

test("queued input retains the same durable content fields across session surfaces", async () => {
  const fixture = activeDeliveryFixture("queued-record-shape");
  try {
    const messageId = crypto.randomUUID();
    const image = {
      type: "image" as const,
      source: { type: "base64" as const, media_type: "image/png" as const, data: "ZmFrZQ==" },
    };
    queueActions.push({
      id: messageId,
      text: "queued content",
      expanded: "queued content",
      blocks: [{ type: "text", text: "queued content" }, image],
    });
    await createPendingInputDrainer({
      promptHookGate: passingPromptHookGate,
      readScreening: readFixtureScreening,
    })(fixture.delivery);
    const desktop = new Session("desktop-record-shape", fixture.delivery.session.cwd);
    const client = { notify: async () => {}, request: async () => ({}) };
    const steering = new TurnSteering({
      session: desktop,
      signal: new AbortController().signal,
      client,
      hooks: new SessionPromptHooks(makeSessionDeps(desktop, new TurnGuard()), client),
    });
    await steering.accept(
      messageId,
      [
        { type: "text", text: "queued content" },
        { type: "image", mimeType: "image/png", data: image.source.data },
      ],
      async () => {},
    );
    const drained = await steering.drain(
      new ConversationRecords(desktop, fixture.delivery.turnState),
    );
    expect(drained[0]?.recordUuid).toBe(messageId);
    const records = [fixture.delivery.session, desktop].map((session) =>
      readFileSync(sessionPathForCwd(session.storageCwd, session.id), "utf8"),
    );
    const shape = (source: string) => {
      const value: unknown = JSON.parse(source.trim());
      if (!isRecord(value)) throw new Error("Missing delivery envelope");
      const { uuid, timestamp, sessionId, permissionMode, ...content } = value;
      expect(typeof uuid).toBe("string");
      expect(typeof timestamp).toBe("string");
      expect(typeof sessionId).toBe("string");
      return { permissionMode, content };
    };
    const terminal = shape(records[0]!);
    const acp = shape(records[1]!);
    expect(acp.content).toEqual(terminal.content);
    expect(terminal.permissionMode).toBeUndefined();
    expect(acp.permissionMode).toBe(fixture.delivery.turnState.permissionMode);
    const evidence = process.env.OTHERSIDE_ACP_TURN_EVIDENCE;
    if (evidence) {
      writeFileSync(join(evidence, "terminal-drained-record.jsonl"), records[0]!);
      writeFileSync(join(evidence, "acp-drained-record.jsonl"), records[1]!);
    }
  } finally {
    queueActions.clear();
    fixture.dispose();
  }
});

test("prompt hook context retains every durable content field across session surfaces", async () => {
  const fixture = activeDeliveryFixture("prompt-record-shape");
  try {
    const terminal = fixture.delivery.session;
    const deps = makeSessionDeps(terminal, new TurnGuard());
    deps.agent.runTurn = async function* () {
      yield { kind: "turn_end", turn: 1, stopReason: "stop" };
    };
    await createRunSubmittedTurn(deps, {
      handleSlash: () => false,
      requestBackgroundResume: () => {},
    })("hello context fixture", { additionalContext: ["fixture context"] });
    const desktop = new Session("desktop-prompt-record", terminal.cwd);
    const records = new ConversationRecords(desktop, fixture.delivery.turnState);
    await records.prompt([{ type: "text", text: "hello context fixture" }], {
      additionalContext: ["fixture context"],
    });
    const envelopes = [terminal, desktop].map((session) => {
      const source = readFileSync(sessionPathForCwd(session.storageCwd, session.id), "utf8");
      const parsed: unknown[] = source
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const envelope = parsed.find((value) => isRecord(value) && value.type === "user");
      if (!isRecord(envelope) || !isRecord(envelope._os))
        throw new Error("Missing prompt envelope");
      const { uuid, timestamp, sessionId, _os, ...content } = envelope;
      const { submissionId, ...sidecar } = _os;
      expect(typeof uuid).toBe("string");
      expect(typeof timestamp).toBe("string");
      expect(typeof sessionId).toBe("string");
      return { content: { ...content, _os: sidecar }, submissionId };
    });
    expect(envelopes[1]?.content).toEqual(envelopes[0]?.content);
    expect(typeof envelopes[0]?.submissionId).toBe("string");
    expect(envelopes[1]?.submissionId).toBeUndefined();
  } finally {
    queueActions.clear();
    fixture.dispose();
  }
});

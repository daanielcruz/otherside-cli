import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { list as listTasks } from "@/engine/background/tasks/background.ts";
import { bootstrapLlmApiRegistry, registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { FakeAudioComponent } from "@/engine/voice/conversation/__tests__/audio-component-fixture.ts";
import type { WorkReply } from "@/engine/voice/conversation/contract.ts";
import { heldConversation } from "@/engine/voice/conversation-holder.ts";
import { WORK_CANCELLED } from "@/engine/voice/spoken-work.ts";
import { voiceNextLineReminder } from "@/harness/routines/voice-conversation/index.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { deleteFor, saveFor } from "@/kernel/storage/credentials.ts";
import type { ProtocolObject } from "@/modes/acp/protocol/types.ts";
import { AcpServer } from "@/modes/acp/server.ts";
import {
  modelRequests,
  registerConversationTurnFixture,
  releaseHelper,
  removeConversationTurnFixture,
  TURN_MODEL,
} from "./conversation-turn-fixture.ts";
import { ConversationClient, ScriptedVoice } from "./conversation-voice-fixture.ts";

const startCwd = process.cwd();
let root = "";
let client: ConversationClient;
let server: AcpServer;
let voice: ScriptedVoice;
/** The id of the call `openCall` started, as its answer gave it. */
let openConversation: unknown;

beforeAll(() => {
  bootstrapLlmApiRegistry();
  registerAllProviders();
  registerAllBuiltins();
  registerConversationTurnFixture();
});

afterEach(async () => {
  releaseHelper();
  await server.close();
  await heldConversation()?.conversation.stop();
  await deleteFor("codex");
  process.chdir(startCwd);
  removeScratch(root);
});

afterAll(() => {
  process.chdir(startCwd);
  removeConversationTurnFixture();
});

/** A connection with one open session, its spoken conversation live. */
async function openCall(): Promise<string> {
  root = mkdtempSync(join(tmpdir(), "fixture-acp-background-agent-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(configRoot(), { recursive: true });
  writeFileSync(
    join(configRoot(), "settings.json"),
    JSON.stringify({
      defaultProvider: "codex",
      defaultModel: TURN_MODEL,
      defaultMode: "default",
      memoryRecall: false,
    }),
  );
  await saveFor("codex", {
    accessToken: "fixture",
    refreshToken: "fixture",
    accountId: "fixture-account",
    expiresAt: 4e12,
  });
  process.chdir(workspace);
  voice = new ScriptedVoice();
  client = new ConversationClient();
  server = new AcpServer(client, {
    conversation: { component: () => new FakeAudioComponent(), provider: async () => voice },
  });
  await call("initialize", { protocolVersion: 2 });
  const created = await call("session/new", { cwd: workspace, mcpServers: [] });
  const sessionId = created.sessionId as string;
  ({ conversationId: openConversation } = await call("_otherside/conversation_start", {
    sessionId,
  }));
  await until(() => voice.listener !== null, "the call");
  return sessionId;
}

async function call(method: string, params?: unknown): Promise<ProtocolObject> {
  const reply = await server.request(method, params);
  reply.afterResponse?.();
  return reply.result as ProtocolObject;
}

async function until(condition: () => boolean, what: string, timeout = 5_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen in time`);
    await Bun.sleep(5);
  }
}

function workAsked(): ProtocolObject[] {
  return client.log.received("_otherside/conversation_work");
}

/** The client runs the work the agent named, as its prompt, and waits for it to end. */
async function runWork(sessionId: string, work: ProtocolObject | undefined): Promise<void> {
  if (!work) throw new Error("no work was named");
  await runPrompt(sessionId, {
    prompt: [{ type: "text", text: work.text }],
    _meta: { "otherside/voiceWork": work.workId },
  });
}

async function runPrompt(sessionId: string, params: ProtocolObject): Promise<void> {
  const before = client.log.received("session/update").length;
  await call("session/prompt", { sessionId, ...params });
  await until(
    () =>
      client.log
        .received("session/update")
        .slice(before)
        .some(
          (params) =>
            params.sessionId === sessionId &&
            (params.update as ProtocolObject).sessionUpdate === "state_update" &&
            (params.update as ProtocolObject).state === "idle",
        ),
    "the prompt's end",
  );
}

const spoken = (replies: readonly WorkReply[]): WorkReply[] =>
  replies.filter((reply) => reply.kind !== "step");

describe("a spoken request whose turn starts a background agent", () => {
  test("reads the voice reminder right before its words with no coordinator note, and closes with its turn's last words while the agent runs", async () => {
    const sessionId = await openCall();
    voice.say("model", "turn_model_0", "Shall I check it?", true);
    voice.say("user", "turn_user_1", "Yes, check it.", true);
    voice.work("item_work_1", "delegate the placeholder check");
    await until(() => workAsked().length === 1, "the work");
    const requestsBefore = modelRequests.length;
    await runWork(sessionId, workAsked()[0]);

    const first = modelRequests[requestsBefore] ?? [];
    const texts = first
      .filter((message) => message.role === "user")
      .flatMap((message) =>
        message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
      );
    const words = texts.indexOf("delegate the placeholder check");
    expect(words).toBeGreaterThan(0);
    expect(texts[words - 1]).toBe(voiceNextLineReminder());
    expect(texts.some((text) => text.includes("The request above came by voice."))).toBe(false);
    const record = first
      .flatMap((message) => message.content)
      .find(
        (block) => block.type === "tool_result" && block.tool_use_id.startsWith("voicecallrecord_"),
      );
    expect(record?.type === "tool_result" ? String(record.content) : "").toMatch(
      /\(voice\): Shall I check it\?\n<\/voice-call-talk>\n<voice-call-talk>\nUser \(voice\): Yes, check it\.\n<\/voice-call-talk>$/,
    );

    await until(
      () => voice.answersTo("item_work_1").some((reply) => reply.kind === "final"),
      "the answer",
    );
    expect(spoken(voice.answersTo("item_work_1"))).toEqual([{ kind: "final", text: "Started." }]);
    const agent = () => listTasks().findLast((task) => task.description === "placeholder check");
    expect(agent()?.status).toBe("running");

    releaseHelper();
    await until(() => agent()?.status === "completed", "the agent's completion", 10_000);
    await Bun.sleep(150);
    expect(workAsked()).toHaveLength(1);
    expect(voice.answersTo("item_work_1").filter((reply) => reply.kind === "final")).toHaveLength(
      1,
    );
  }, 30_000);

  test("asks the client to stop the prompt when the voice withdraws a request whose turn runs, and closes it as cancelled", async () => {
    const sessionId = await openCall();
    voice.work("item_work_1", "write a placeholder note");
    await until(() => workAsked().length === 1, "the work");
    const workId = workAsked()[0]?.workId;
    void call("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "write a placeholder note" }],
      _meta: { "otherside/voiceWork": workId },
    });
    await until(() => client.asked.length === 1, "the permission that holds the turn", 10_000);
    voice.listener?.onSignal({ kind: "cancelWork" });
    await until(
      () => client.log.received("_otherside/conversation_work_cancel").length === 1,
      "the withdrawal sent to the client",
    );
    expect(client.log.received("_otherside/conversation_work_cancel")[0]?.workId).toBe(workId);
    expect(spoken(voice.answersTo("item_work_1")).at(-1)).toEqual({
      kind: "final",
      text: WORK_CANCELLED,
      failed: true,
    });
    const before = client.log.received("session/update").length;
    await call("session/cancel", { sessionId });
    client.asked[0]?.answer({ outcome: { outcome: "cancelled" } });
    await until(
      () =>
        client.log
          .received("session/update")
          .slice(before)
          .some((params) => (params.update as ProtocolObject).state === "idle"),
      "the prompt's end",
    );
    expect(spoken(voice.answersTo("item_work_1"))).toHaveLength(1);
  }, 30_000);

  test("only the originating session takes in the agent's outcome, once, even after reload", async () => {
    const sessionId = await openCall();
    voice.work("item_work_1", "delegate the placeholder check");
    await until(() => workAsked().length === 1, "the work");
    await runWork(sessionId, workAsked()[0]);
    await call("_otherside/conversation_stop", {
      conversationId: openConversation,
    });
    const helper = listTasks().find((task) => task.sessionId === sessionId);
    if (!helper) throw new Error("no helper for the session");
    const setup = { cwd: process.cwd(), mcpServers: [] };
    const other = await call("session/new", setup);
    if (typeof other.sessionId !== "string") throw new Error("no second session");
    expect(other.sessionId).not.toBe(sessionId);
    // A typed turn in another session must not wait for this helper either.
    await runPrompt(other.sessionId, { prompt: [{ type: "text", text: "hello" }] });
    releaseHelper();
    await until(
      () => listTasks().some((task) => task.id === helper.id && task.status === "completed"),
      "the helper's completion",
    );

    async function askAfterReload(id: string): Promise<string[]> {
      await call("session/close", { sessionId: id });
      await call("session/load", { sessionId: id, ...setup });
      const before = modelRequests.length;
      await runPrompt(id, { prompt: [{ type: "text", text: "what changed?" }] });
      expect(modelRequests).toHaveLength(before + 1);
      const lastUser = modelRequests[before]?.findLast((message) => message.role === "user");
      const texts = lastUser?.content.flatMap((block) =>
        block.type === "text" ? [block.text] : [],
      );
      expect(texts).toContain("what changed?");
      return texts ?? [];
    }

    expect((await askAfterReload(other.sessionId)).join("\n")).not.toContain(helper.id);
    const received = await askAfterReload(sessionId);
    expect(received.filter((text) => text.includes(helper.id))).toHaveLength(1);
    expect((await askAfterReload(sessionId)).join("\n")).not.toContain(helper.id);
  }, 30_000);

  test("leaves the agent running as any other when the call ends", async () => {
    const sessionId = await openCall();
    voice.work("item_work_1", "delegate the placeholder check");
    await until(() => workAsked().length === 1, "the work");
    await runWork(sessionId, workAsked()[0]);
    const before = voice.answersTo("item_work_1").length;
    const conversationId = openConversation;
    await call("_otherside/conversation_stop", { conversationId });
    await Bun.sleep(150);
    expect(listTasks().findLast((task) => task.description === "placeholder check")?.status).toBe(
      "running",
    );
    expect(voice.answersTo("item_work_1")).toHaveLength(before);
  }, 30_000);
});

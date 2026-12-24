import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrapLlmApiRegistry, registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { findSessionPath } from "@/engine/session/paths.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { FakeAudioComponent } from "@/engine/voice/conversation/__tests__/audio-component-fixture.ts";
import { heldConversation } from "@/engine/voice/conversation-holder.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { formatClockTime } from "@/kernel/std/text/clock-time.ts";
import { deleteFor, saveFor } from "@/kernel/storage/credentials.ts";
import type { ProtocolObject } from "@/modes/acp/protocol/types.ts";
import { AcpServer } from "@/modes/acp/server.ts";
import {
  modelRequests,
  registerConversationTurnFixture,
  removeConversationTurnFixture,
  TURN_MODEL,
} from "./conversation-turn-fixture.ts";
import { ConversationClient, ScriptedVoice } from "./conversation-voice-fixture.ts";

const startCwd = process.cwd();
const HANG_UP_SUMMARY = "The user held a spoken conversation";
let root = "";
let workspace = "";
let client: ConversationClient;
let server: AcpServer;
let voice: ScriptedVoice;

beforeAll(() => {
  bootstrapLlmApiRegistry();
  registerAllProviders();
  registerAllBuiltins();
  registerConversationTurnFixture();
});

afterEach(async () => {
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

/** A new agent connection on the same folder, as a client reconnecting would open. */
async function connect(version: 1 | 2 = 2): Promise<void> {
  voice = new ScriptedVoice();
  client = new ConversationClient();
  server = new AcpServer(client, {
    conversation: { component: () => new FakeAudioComponent(), provider: async () => voice },
  });
  await call("initialize", { protocolVersion: version });
}

async function open(): Promise<string> {
  root = mkdtempSync(join(tmpdir(), "fixture-acp-voice-history-"));
  workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(configRoot(), { recursive: true });
  writeFileSync(
    join(configRoot(), "settings.json"),
    JSON.stringify({
      defaultProvider: "codex",
      defaultModel: TURN_MODEL,
      defaultMode: "yolo",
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
  await connect();
  const created = await call("session/new", { cwd: workspace, mcpServers: [] });
  return created.sessionId as string;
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

function sent(method: string): ProtocolObject[] {
  return client.log.received(method);
}

/** The session updates a spoken conversation leaves in a session's history. */
function voiceUpdates(sessionId: string): ProtocolObject[] {
  return sent("session/update")
    .filter((params) => params.sessionId === sessionId)
    .map((params) => params.update as ProtocolObject)
    .filter(
      (update) =>
        update.sessionUpdate === "_otherside/voice_chat" ||
        (update.sessionUpdate === "_otherside/notice" &&
          String(update.notice).startsWith("voiceChat")),
    );
}

function idle(sessionId: string): boolean {
  return sent("session/update").some(
    (params) =>
      params.sessionId === sessionId &&
      (params.update as ProtocolObject).sessionUpdate === "state_update" &&
      (params.update as ProtocolObject).state === "idle",
  );
}

/** One spoken conversation: a question, work handed over and run as the client's prompt, a reply. */
async function holdOne(sessionId: string): Promise<void> {
  const { conversationId } = await call("_otherside/conversation_start", { sessionId });
  await until(() => voice.listener !== null, "the call");
  voice.say("user", "turn_user_1", "What is in", false);
  voice.work("item_work_1", "list the placeholder folder");
  voice.say("user", "turn_user_1", "What is in this folder?", true);
  await until(() => sent("_otherside/conversation_work").length === 1, "the work request");
  const workId = sent("_otherside/conversation_work")[0]?.workId;
  voice.say("model", "turn_model_1", "Let me look.", true);
  await call("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "list the placeholder folder" }],
    _meta: { "otherside/voiceWork": workId },
  });
  await until(
    () => voice.answersTo("item_work_1").some((reply) => reply.kind === "final"),
    "the answer",
  );
  voice.say("model", "turn_model_2", "It holds one placeholder file, which was", true);
  await call("_otherside/conversation_stop", { conversationId });
}

describe("a spoken conversation in the session's history", () => {
  test("is announced as it starts and ends, replayed on load, read back, and carried into a fork", async () => {
    const sessionId = await open();
    await holdOne(sessionId);
    await until(() => voiceUpdates(sessionId).length === 3, "the history updates");
    const live = voiceUpdates(sessionId);
    const [started, stopped, chat] = live;
    expect(started).toMatchObject({
      sessionUpdate: "_otherside/notice",
      notice: "voiceChatStarted",
      provider: "Codex",
    });
    expect(started?.text).toBe(
      `Started voice chat · ${formatClockTime(new Date(String(started?.startedAt)))}`,
    );
    expect(stopped).toMatchObject({
      sessionUpdate: "_otherside/notice",
      notice: "voiceChatStopped",
      text: expect.stringMatching(/^Stopped voice chat · \d+s$/),
      conversationId: started?.conversationId,
    });
    expect(chat).toMatchObject({
      sessionUpdate: "_otherside/voice_chat",
      conversationId: started?.conversationId,
      provider: "Codex",
      cause: "stopped",
      lines: [
        { speaker: "user", text: "What is in this folder?" },
        {
          speaker: "work",
          request: "list the placeholder folder",
          answer: "Done: list the placeholder folder",
        },
        { speaker: "model", text: "Let me look." },
        { speaker: "model", text: "It holds one placeholder file, which was" },
      ],
    });
    const ended = sent("_otherside/conversation_ended")[0];
    expect(
      client.log.notifications.findIndex(
        (frame) => (frame.params as ProtocolObject).update === chat,
      ),
    ).toBeGreaterThan(client.log.notifications.findIndex((frame) => frame.params === ended));

    await server.close();
    await connect();
    await call("session/load", { sessionId, cwd: workspace, mcpServers: [] });
    expect(voiceUpdates(sessionId)).toEqual(live);

    const read = await call("_otherside/session_read", { sessionId });
    const items = (read.items as ProtocolObject[])
      .map((item) => item.update as ProtocolObject)
      .filter((update) => live.some((entry) => entry.sessionUpdate === update.sessionUpdate));
    expect(items.filter((update) => String(update.notice ?? "voice").startsWith("voice"))).toEqual(
      live,
    );

    const fork = await call("session/fork", { sessionId, cwd: workspace, mcpServers: [] });
    const forked = await call("_otherside/session_read", { sessionId: fork.sessionId });
    expect(
      (forked.items as ProtocolObject[])
        .map((item) => item.update as ProtocolObject)
        .filter((update) => update.sessionUpdate === "_otherside/voice_chat"),
    ).toEqual([chat as ProtocolObject]);
  }, 20_000);

  test("reaches the session's model as call records, the talk said after its last turn after a reload", async () => {
    const sessionId = await open();
    await holdOne(sessionId);
    await until(() => voiceUpdates(sessionId).length === 3, "the history updates");
    expect(readFileSync(findSessionPath(sessionId) ?? "", "utf8")).not.toContain(HANG_UP_SUMMARY);
    await server.close();
    await connect();
    await call("session/load", { sessionId, cwd: workspace, mcpServers: [] });
    const before = modelRequests.length;
    await call("session/prompt", { sessionId, prompt: [{ type: "text", text: "and now?" }] });
    await until(() => idle(sessionId), "the typed turn's end");
    const request = modelRequests.at(-1) ?? [];
    expect(modelRequests.length).toBeGreaterThan(before);
    const blocks = request.flatMap((message) => message.content);
    const records = blocks.flatMap((block, index) =>
      block.type === "tool_result" && block.tool_use_id.startsWith("voicecallrecord_")
        ? [{ index, content: String(block.content) }]
        : [],
    );
    expect(records.map((record) => record.content)).toEqual([
      expect.stringMatching(
        /<voice-call-talk>\nUser \(voice\): What is in this folder\?\n<\/voice-call-talk>\n<voice-call-talk>\n.+ \(voice\): Let me look\.\n<\/voice-call-talk>$/,
      ),
      expect.stringMatching(
        /\(voice\): It holds one placeholder file, which was\n<\/voice-call-talk>$/,
      ),
    ]);
    const typed = blocks.findIndex((block) => block.type === "text" && block.text === "and now?");
    expect(records.at(-1)?.index ?? Number.POSITIVE_INFINITY).toBeLessThan(typed);
  }, 20_000);

  test("a protocol 1 client receives the standard updates only", async () => {
    const sessionId = await open();
    await server.close();
    await connect(1);
    await call("session/load", { sessionId, cwd: workspace, mcpServers: [] });
    await holdOne(sessionId);
    await until(() => sent("_otherside/conversation_ended").length === 1, "the ending");
    expect(voiceUpdates(sessionId)).toEqual([]);
  }, 20_000);
});

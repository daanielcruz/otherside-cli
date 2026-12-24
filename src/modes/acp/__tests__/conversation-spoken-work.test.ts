import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrapLlmApiRegistry, registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { FakeAudioComponent } from "@/engine/voice/conversation/__tests__/audio-component-fixture.ts";
import { heldConversation } from "@/engine/voice/conversation-holder.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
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

const APPROVAL_NOTICE = "Only the app, and no spoken word, can settle what the work waits for: ";

const startCwd = process.cwd();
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

/** A connection in the mode that asks before a command or an edit, with one open session. */
async function open(): Promise<string> {
  root = mkdtempSync(join(tmpdir(), "fixture-acp-spoken-work-"));
  workspace = join(root, "workspace");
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

function updates(sessionId: string): ProtocolObject[] {
  return client.log
    .received("session/update")
    .filter((params) => params.sessionId === sessionId)
    .map((params) => params.update as ProtocolObject);
}

/**
 * The user asks aloud; the voice hands the request over and the client runs it as the
 * session's prompt, as it runs a typed one. The permission it raises is answered on screen,
 * after the user has said yes aloud, which answers nothing. The voice is told the result
 * and says so, and the call ends.
 */
async function speakWork(
  sessionId: string,
  words: { asked: string; request: string; reply: string },
): Promise<{ permission: ProtocolObject; chat: ProtocolObject }> {
  await call("_otherside/conversation_start", { sessionId });
  await until(() => voice.listener !== null, "the call");
  voice.say("user", "turn_user_1", words.asked, true);
  voice.work("item_work_1", words.request);
  await until(() => client.log.received("_otherside/conversation_work").length === 1, "the work");
  const workId = client.log.received("_otherside/conversation_work")[0]?.workId;
  voice.say("model", "turn_model_1", "On it.", true);
  const prompting = call("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: words.request }],
    _meta: { "otherside/voiceWork": workId },
  });
  await until(() => client.asked.length === 1, "the permission request", 10_000);
  const [asked] = client.asked;
  if (!asked) throw new Error("no permission was asked");
  await until(
    () =>
      voice
        .answersTo("item_work_1")
        .some((reply) => reply.kind === "progress" && reply.text.startsWith(APPROVAL_NOTICE)),
    "the voice told that a permission waits",
    10_000,
  );
  voice.say("user", "turn_user_2", "Yes, go ahead.", true);
  await Bun.sleep(100);
  expect(client.asked).toHaveLength(1);
  asked.answer({ outcome: { outcome: "selected", optionId: "allow_once" } });
  await prompting;
  await until(
    () => voice.answersTo("item_work_1").some((reply) => reply.kind === "final"),
    "the answer to the voice",
  );
  voice.say("model", "turn_model_2", words.reply, true);
  const conversationId = client.log.received("_otherside/conversation_changed")[0]?.conversationId;
  await call("_otherside/conversation_stop", { conversationId });
  await until(
    () => updates(sessionId).some((update) => update.sessionUpdate === "_otherside/voice_chat"),
    "the transcript",
  );
  const chat = updates(sessionId).find(
    (update) => update.sessionUpdate === "_otherside/voice_chat",
  );
  return { permission: asked.params, chat: chat ?? {} };
}

/** The tools the turn ran, in the session's history between the call's start and its end. */
function toolsRun(sessionId: string): unknown[] {
  const history = updates(sessionId);
  const started = history.findIndex((update) => update.notice === "voiceChatStarted");
  const stopped = history.findIndex((update) => update.notice === "voiceChatStopped");
  return history
    .slice(started, stopped)
    .filter(
      (update) => update.sessionUpdate === "tool_call_update" && update.status === "completed",
    )
    .map((update) => update.kind);
}

describe("work asked aloud runs as the session's own turn", () => {
  test("a shell command: asked on screen, run, reported to the voice, and kept where it happened", async () => {
    const sessionId = await open();
    const output = join(workspace, "spoken-check.txt");
    const { permission, chat } = await speakWork(sessionId, {
      asked: "Run the placeholder check, please.",
      request: "run the placeholder check",
      reply: "The check ran.",
    });

    expect(permission.sessionId).toBe(sessionId);
    expect(JSON.stringify((permission.subject as ProtocolObject).toolCall)).toContain("printf ran");
    expect(readFileSync(output, "utf8")).toBe("ran");
    expect(toolsRun(sessionId)).toEqual(["execute"]);
    expect(voice.call.news[0]).toEqual({ kind: "activity", running: true });
    expect(voice.call.news.filter((news) => news.kind !== "activity")).toEqual([]);
    expect(voice.answersTo("item_work_1").at(-1)).toEqual({
      kind: "final",
      text: "Done: run the placeholder check",
    });
    expect(chat.lines).toMatchObject([
      { speaker: "user", text: "Run the placeholder check, please." },
      {
        speaker: "work",
        request: "run the placeholder check",
        answer: "Done: run the placeholder check",
      },
      { speaker: "model", text: "On it." },
      { speaker: "user", text: "Yes, go ahead." },
      { speaker: "model", text: "The check ran." },
    ]);
  }, 20_000);

  test("a file edit: asked on screen, written, reported to the voice, and kept where it happened", async () => {
    const sessionId = await open();
    const note = join(workspace, "spoken.txt");
    const { permission, chat } = await speakWork(sessionId, {
      asked: "Write a placeholder note.",
      request: "write a placeholder note",
      reply: "The note is written.",
    });

    expect(permission.sessionId).toBe(sessionId);
    expect(JSON.stringify((permission.subject as ProtocolObject).toolCall)).toContain("spoken.txt");
    expect(readFileSync(note, "utf8")).toBe("placeholder\n");
    expect(toolsRun(sessionId)).toEqual(["edit"]);
    expect(existsSync(join(workspace, "spoken-check.txt"))).toBe(false);
    expect(voice.answersTo("item_work_1").at(-1)).toEqual({
      kind: "final",
      text: "Done: write a placeholder note",
    });
    expect(chat.lines).toMatchObject([
      { speaker: "user", text: "Write a placeholder note." },
      {
        speaker: "work",
        request: "write a placeholder note",
        answer: "Done: write a placeholder note",
      },
      { speaker: "model", text: "On it." },
      { speaker: "user", text: "Yes, go ahead." },
      { speaker: "model", text: "The note is written." },
    ]);
  }, 20_000);
});

describe("a message typed during the call", () => {
  test("reaches the session's model as typed, and the voice is told it, the answer and when the turn ends", async () => {
    const sessionId = await open();
    await call("_otherside/conversation_start", { sessionId });
    await until(() => voice.listener !== null, "the call");
    await until(
      () => client.log.received("_otherside/conversation_changed").length > 0,
      "the call going live",
    );
    const typed = "check the placeholder notes";
    await call("session/prompt", { sessionId, prompt: [{ type: "text", text: typed }] });
    await until(
      () => voice.call.news.some((news) => news.kind === "activity" && !news.running),
      "the end of the turn told to the voice",
    );
    const news = voice.call.news.filter((item) => item.kind !== "step");
    // A typed message may be observed before its turn starts, or in the first running snapshot.
    expect(news.slice(0, 2)).toEqual(
      expect.arrayContaining([
        { kind: "activity", running: true },
        { kind: "message", text: typed },
      ]),
    );
    expect(news.slice(2)).toEqual([
      { kind: "answer", text: `Done: ${typed}` },
      { kind: "activity", running: false },
    ]);
    expect(voice.call.answers).toEqual([]);
    expect(client.log.received("_otherside/conversation_work")).toEqual([]);
    const asked = modelRequests.at(-1)?.findLast((message) => message.role === "user");
    expect(asked?.content).toContainEqual({ type: "text", text: typed });
    voice.say("model", "turn_model_1", "The notes are checked.", true);
    const conversationId = client.log.received("_otherside/conversation_changed")[0]
      ?.conversationId;
    await call("_otherside/conversation_stop", { conversationId });
    await until(
      () => updates(sessionId).some((update) => update.sessionUpdate === "_otherside/voice_chat"),
      "the transcript",
    );
    const replies = updates(sessionId).filter(
      (update) => update.sessionUpdate === "agent_message_chunk",
    );
    expect(replies.map((update) => (update.content as ProtocolObject).text)).toEqual([
      `Done: ${typed}`,
    ]);
  }, 20_000);
});

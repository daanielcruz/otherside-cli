import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetDevtoolsForTest } from "@/devtools/config.ts";
import {
  FakeAudioComponent,
  tone,
} from "@/engine/voice/conversation/__tests__/audio-component-fixture.ts";
import type {
  ConversationEvent,
  WorkDelegate,
  WorkRequest,
} from "@/engine/voice/conversation/contract.ts";
import { type Conversation, startConversation } from "@/engine/voice/conversation/conversation.ts";
import { createVoicePeer } from "@/engine/voice/conversation/peer.ts";
import { voiceConversationInstructions } from "@/harness/routines/voice-conversation/index.ts";
import { loadFor, saveFor } from "@/kernel/storage/credentials.ts";
import { getSessionState } from "../../transport/state.ts";
import { codexConversationProvider, VOICE_REFUSED } from "../call.ts";
import {
  CALL_ID,
  delegationFrames,
  greetingFrames,
  interruptionFrames,
  replyAcknowledged,
  summaryFrames,
  WORK_ITEM_ID,
  WORK_TEXT,
} from "./capture-script.ts";
import {
  FakeVoiceServer,
  PLACEHOLDER_ACCOUNT_ID,
  placeholderAccessToken,
  REFRESHED_ACCESS_TOKEN,
  waitUntil,
} from "./live-fake.ts";

const fake = new FakeVoiceServer();
process.env.OTHERSIDE_DEVTOOLS_CONFIG = fake.devtoolsConfig(
  mkdtempSync(join(tmpdir(), "codex-voice-")),
);
resetDevtoolsForTest();

const SESSION_ID = "session-placeholder-voice";
const PROJECT_FOLDER = "/placeholder/projects/voice";
const STORED_ACCESS_TOKEN = placeholderAccessToken(3_600);

afterAll(async () => {
  await fake.stop();
  delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
  resetDevtoolsForTest();
});

beforeEach(async () => {
  await fake.reset();
});

async function storeSignIn(expiresAt: number): Promise<void> {
  await saveFor("codex", {
    accessToken: STORED_ACCESS_TOKEN,
    refreshToken: "refresh-placeholder",
    idToken: "id-placeholder",
    accountId: PLACEHOLDER_ACCOUNT_ID,
    expiresAt,
  });
}

interface Running {
  conversation: Conversation;
  component: FakeAudioComponent;
  events: ConversationEvent[];
  requests: WorkRequest[];
}

function start(delegate?: WorkDelegate, voice?: string): Running {
  const component = new FakeAudioComponent();
  const events: ConversationEvent[] = [];
  const requests: WorkRequest[] = [];
  const conversation = startConversation({
    component,
    provider: codexConversationProvider({
      sessionId: SESSION_ID,
      projectFolder: PROJECT_FOLDER,
      model: "gpt-placeholder-coding",
      effort: "low",
      ...(voice !== undefined ? { voice } : {}),
      createPeer: (label) => createVoicePeer({ dataChannelLabel: label, hostAddress: "127.0.0.1" }),
    }),
    delegate: delegate ?? {
      run: async (request) => {
        requests.push(request);
      },
    },
    onEvent: (event) => events.push(event),
  });
  return { conversation, component, events, requests };
}

function header(headers: Array<[string, string]>, name: string): string | undefined {
  return headers.find(([key]) => key === name)?.[1];
}

function finalWords(events: ConversationEvent[]): string[] {
  return events.flatMap((event) =>
    event.kind === "transcript" && event.final ? [`${event.speaker}:${event.text}`] : [],
  );
}

describe("Codex voice conversation against the loopback fake", () => {
  it("forwards only the completed written answer while muted, never the prompt or intermediate steps", async () => {
    await storeSignIn(Date.now() + 3_600_000);
    const { conversation } = start();
    try {
      await waitUntil(() => conversation.state() === "listening", "the call going live", 15_000);
      conversation.setMuted(true);
      conversation.reportSession({ kind: "activity", running: true });
      conversation.reportSession({ kind: "message", text: "Count the files." });
      conversation.reportSession({
        kind: "step",
        step: { kind: "message", text: "Counting.", tools: ["Read"] },
      });
      conversation.reportSession({ kind: "answer", text: "Three files." });
      conversation.reportSession({ kind: "activity", running: false });
      conversation.reportSession({ kind: "answer", text: "Not available.", failed: true });
      await conversation.stop();
      await waitUntil(() => fake.liveSocketClosed, "the socket closing");
      expect(fake.clientFrames).toEqual([
        {
          type: "session.context.append",
          content: [{ type: "input_text", text: "Three files." }],
        },
      ]);
    } finally {
      await conversation.stop();
    }
  });

  it("holds a whole conversation: call, live socket, audio both ways, a delegation and its reply", async () => {
    await storeSignIn(Date.now() + 3_600_000);
    const running = start({
      run: async (request, reply) => {
        running.requests.push(request);
        reply({ kind: "progress", text: "Looking at the project." });
        reply({ kind: "final", text: "It is a placeholder project." });
      },
    });
    const { conversation, component, events } = running;
    await waitUntil(() => conversation.state() === "listening", "the call going live", 15_000);

    const [call] = fake.calls;
    expect(call?.method).toBe("POST");
    expect(call?.path).toBe(
      "/backend-api/wham/realtime/calls?intent=quicksilver&architecture=avas",
    );
    const callHeaders = call?.headers ?? [];
    const threadId = getSessionState(SESSION_ID).threadId;
    expect(header(callHeaders, "authorization")).toBe(`Bearer ${STORED_ACCESS_TOKEN}`);
    expect(header(callHeaders, "chatgpt-account-id")).toBe(PLACEHOLDER_ACCOUNT_ID);
    expect(header(callHeaders, "openai-alpha")).toBe("quicksilver=v2");
    expect(header(callHeaders, "originator")).toBe("Codex Desktop");
    expect(header(callHeaders, "thread-id")).toBe(threadId);
    expect(header(callHeaders, "session-id")).toBe(threadId);
    expect(JSON.parse(header(callHeaders, "x-codex-turn-metadata") ?? "{}")).toEqual({
      thread_source: "voice_chat",
      backend_model_name: "gpt-placeholder-coding",
      backend_thinking_effort: "low",
    });
    expect(header(callHeaders, "cookie")).toBeUndefined();
    expect(header(callHeaders, "x-oai-attestation")).toBeUndefined();
    const body = JSON.parse(call?.body ?? "{}");
    expect(Object.keys(body)).toEqual(["sdp", "session"]);
    expect(body.session.model).toBe("gpt-live-1.1-codex");
    expect(body.session.delegation).toEqual({ type: "client" });
    expect(body.session.audio).toEqual({ output: { voice: "cove" } });
    expect(body.session.instructions).toBe(
      voiceConversationInstructions({ projectFolder: PROJECT_FOLDER }),
    );
    expect(body.session.instructions).toContain(PROJECT_FOLDER);
    expect(Object.keys(body.session)).toEqual([
      "audio",
      "delegation",
      "initial_items",
      "instructions",
      "model",
      "voice_session_id",
    ]);
    expect(body.session.initial_items).toEqual([
      {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: body.session.instructions }],
      },
    ]);
    expect(body.sdp).not.toContain("a=candidate:");

    const [upgrade] = fake.upgrades;
    expect(upgrade?.path).toBe(`/v1/live/${CALL_ID}`);
    const liveHeaders = upgrade?.headers ?? [];
    expect(header(liveHeaders, "x-session-id")).toBe(body.session.voice_session_id);
    expect(header(liveHeaders, "authorization")).toBe(`Bearer ${STORED_ACCESS_TOKEN}`);
    expect(header(liveHeaders, "thread-id")).toBe(threadId);
    expect(header(liveHeaders, "x-codex-turn-metadata")).toBe('{"thread_source":"voice_chat"}');
    expect(header(liveHeaders, "cookie")).toBeUndefined();
    expect(header(liveHeaders, "x-oai-attestation")).toBeUndefined();

    expect(component.io.inputOpen).toBe(true);
    component.io.speak(tone(48_000, 200));
    await waitUntil(() => fake.peer.received >= 10, "microphone audio at the media server");

    fake.send(greetingFrames());
    fake.peer.speak(10);
    await waitUntil(() => component.io.queuedSamples() > 0, "the model heard on the speaker");
    await waitUntil(() => finalWords(events).length === 2, "the greeting turns");
    expect(finalWords(events)).toEqual(["user:Hello, there", "model: Hi! How are you?"]);

    fake.send(delegationFrames());
    await waitUntil(() => fake.clientFrames.length === 2, "the reply to the delegation");
    expect(running.requests).toEqual([{ id: WORK_ITEM_ID, text: WORK_TEXT }]);
    expect(fake.clientFrames).toEqual([
      {
        type: "delegation.context.append",
        delegation_item_id: WORK_ITEM_ID,
        channel: "commentary",
        content: [{ type: "input_text", text: "[STATUS] Looking at the project." }],
      },
      {
        type: "delegation.context.append",
        delegation_item_id: WORK_ITEM_ID,
        channel: "speakable",
        content: [{ type: "input_text", text: "[COMPLETE] It is a placeholder project." }],
      },
    ]);
    fake.send([replyAcknowledged(22_600), replyAcknowledged(22_800), ...summaryFrames()]);
    await waitUntil(() => finalWords(events).length === 5, "the spoken summary");
    expect(finalWords(events).at(-1)).toBe("model: It is a placeholder project.");
    expect(events.some((event) => event.kind === "usage")).toBe(true);

    await conversation.stop();
    expect(component.io.stopped).toBe(true);
    await waitUntil(() => fake.liveSocketClosed, "the live socket closing");
  }, 30_000);

  it("drops playback within 100 ms of the user speaking over the model", async () => {
    await storeSignIn(Date.now() + 3_600_000);
    const { conversation, component } = start();
    await waitUntil(() => conversation.state() === "listening", "the call going live", 15_000);
    const { modelSpeaking, userSpeaks } = interruptionFrames();
    fake.send(modelSpeaking);
    fake.peer.speak(25);
    await waitUntil(() => component.io.queuedSamples() > 0, "the model heard on the speaker");
    expect(conversation.state()).toBe("speaking");
    const sentAt = performance.now();
    fake.send(userSpeaks);
    await waitUntil(() => component.io.clears > 0, "playback dropped", 1_000);
    const elapsed = performance.now() - sentAt;
    expect(component.io.queuedSamples()).toBe(0);
    expect(elapsed).toBeLessThan(100);
    expect(conversation.state()).toBe("listening");
    await conversation.stop();
  }, 30_000);

  it("ends with the service's own reason when call create is refused, and goes no further", async () => {
    await fake.reset({ callStatus: 403 });
    await storeSignIn(Date.now() + 3_600_000);
    const { conversation, component } = start();
    const reason = await conversation.ended;
    expect(reason).toBe(`${VOICE_REFUSED} The service said: placeholder refusal (HTTP 403).`);
    expect(fake.calls).toHaveLength(1);
    expect(fake.upgrades).toHaveLength(0);
    expect(component.io.inputOpen).toBe(false);
  }, 15_000);

  it("ends with a plain refusal when the live socket upgrade is refused, without retrying", async () => {
    await fake.reset({ upgradeStatus: 403 });
    await storeSignIn(Date.now() + 3_600_000);
    const { conversation, component } = start();
    const reason = await conversation.ended;
    expect(reason.startsWith(`${VOICE_REFUSED} The live socket`)).toBe(true);
    expect(fake.calls).toHaveLength(1);
    expect(fake.upgrades).toHaveLength(1);
    expect(component.io.inputOpen).toBe(false);
  }, 15_000);

  it("ends with a plain refusal when the socket closes before the session starts", async () => {
    await fake.reset({ startSession: false });
    await storeSignIn(Date.now() + 3_600_000);
    const { conversation, component } = start();
    await waitUntil(() => fake.upgrades.length === 1, "the upgrade", 15_000);
    await Bun.sleep(50);
    fake.hangUp();
    const reason = await conversation.ended;
    expect(reason).toBe(`${VOICE_REFUSED} The live socket was closed before the session started.`);
    expect(component.io.inputOpen).toBe(false);
  }, 15_000);

  it("renews an expired sign-in through the provider's own path before calling", async () => {
    await storeSignIn(Date.now() - 60_000);
    // The token address is read when the provider loads, possibly before this file set it.
    const realFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const local = url.endsWith("/oauth/token") ? `${fake.origin}/oauth/token` : url;
        return realFetch(local, init);
      },
      { preconnect: realFetch.preconnect },
    ) as typeof fetch;
    const { conversation } = start();
    try {
      await waitUntil(() => conversation.state() === "listening", "the call going live", 15_000);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(fake.refreshes).toHaveLength(1);
    expect(header(fake.calls[0]?.headers ?? [], "authorization")).toBe(
      `Bearer ${REFRESHED_ACCESS_TOKEN}`,
    );
    expect(await loadFor("codex")).toMatchObject({ accessToken: REFRESHED_ACCESS_TOKEN });
    await conversation.stop();
  }, 30_000);

  it("ends when the server closes the live socket during the call", async () => {
    await storeSignIn(Date.now() + 3_600_000);
    const { conversation, component } = start();
    await waitUntil(() => conversation.state() === "listening", "the call going live", 15_000);
    fake.hangUp();
    expect(await conversation.ended).toBe("The Codex voice call closed.");
    expect(component.io.stopped).toBe(true);
  }, 30_000);

  it("sends the configured voice slug and falls back to cove for an unknown voice", async () => {
    await storeSignIn(Date.now() + 3_600_000);
    const chosen = start(undefined, "rio");
    try {
      await waitUntil(() => chosen.conversation.state() === "listening", "chosen voice", 15_000);
      expect(JSON.parse(fake.calls[0]?.body ?? "{}").session.audio).toEqual({
        output: { voice: "rio" },
      });
    } finally {
      await chosen.conversation.stop();
    }

    await fake.reset();
    const fallback = start(undefined, "retired-voice");
    try {
      await waitUntil(
        () => fallback.conversation.state() === "listening",
        "fallback voice",
        15_000,
      );
      expect(JSON.parse(fake.calls[0]?.body ?? "{}").session.audio).toEqual({
        output: { voice: "cove" },
      });
    } finally {
      await fallback.conversation.stop();
    }
  }, 30_000);
});

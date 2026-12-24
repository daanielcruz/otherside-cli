import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetDevtoolsForTest } from "@/devtools/config.ts";
import {
  FakeVoiceService,
  voiceMessage,
} from "@/engine/providers/antigravity/conversation/__tests__/fake-voice-service.ts";
import { geminiConversationProvider } from "@/engine/providers/antigravity/conversation/provider.ts";
import type { VoiceFacts } from "@/engine/providers/antigravity/conversation/service.ts";
import { settingsMessage } from "@/engine/providers/antigravity/conversation/wire.ts";
import { bootstrapLlmApiRegistry, registerAllProviders } from "@/engine/providers/bootstrap.ts";
import {
  delegationFrames,
  greetingFrames,
  WORK_TEXT,
} from "@/engine/providers/codex/conversation/__tests__/capture-script.ts";
import {
  FakeVoiceServer,
  PLACEHOLDER_ACCOUNT_ID,
  placeholderAccessToken,
} from "@/engine/providers/codex/conversation/__tests__/live-fake.ts";
import { codexConversationProvider } from "@/engine/providers/codex/conversation/call.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import {
  FakeAudioComponent,
  tone,
} from "@/engine/voice/conversation/__tests__/audio-component-fixture.ts";
import {
  isLoopbackUrl,
  watchNetwork,
} from "@/engine/voice/conversation/__tests__/network-watch.ts";
import type { ConversationProvider } from "@/engine/voice/conversation/contract.ts";
import { createVoicePeer } from "@/engine/voice/conversation/peer.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { deleteFor, saveFor } from "@/kernel/storage/credentials.ts";
import type { ProtocolObject } from "@/modes/acp/protocol/types.ts";
import { AcpServer } from "@/modes/acp/server.ts";
import {
  registerConversationTurnFixture,
  removeConversationTurnFixture,
  TURN_MODEL,
} from "./conversation-turn-fixture.ts";
import { RecordingClient } from "./settings-client.ts";

const startCwd = process.cwd();
let root = "";
let server: AcpServer | null = null;

beforeAll(() => {
  bootstrapLlmApiRegistry();
  registerAllProviders();
  registerAllBuiltins();
  registerConversationTurnFixture();
});

afterAll(() => removeConversationTurnFixture());

afterEach(async () => {
  await server?.close();
  server = null;
  await deleteFor("codex");
  await deleteFor("antigravity");
  delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
  resetDevtoolsForTest();
  process.chdir(startCwd);
  removeScratch(root);
});

async function until(condition: () => boolean, what: string, timeout = 15_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen in time`);
    await Bun.sleep(5);
  }
}

/** A connection whose conversations open `provider` on a fake microphone and speaker. */
async function connect(
  sessionProvider: "codex" | "antigravity",
  component: FakeAudioComponent,
  provider: (sessionId: string) => ConversationProvider,
) {
  root = mkdtempSync(join(tmpdir(), "fixture-acp-voice-loopback-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(configRoot(), { recursive: true });
  writeFileSync(
    join(configRoot(), "settings.json"),
    JSON.stringify({
      defaultProvider: sessionProvider,
      defaultModel: TURN_MODEL,
      memoryRecall: false,
    }),
  );
  process.chdir(workspace);
  const client = new RecordingClient();
  const opened = new AcpServer(client, {
    conversation: {
      component: () => component,
      provider: async (_provider, session) => provider(session.session.id),
    },
  });
  server = opened;
  const call = async (method: string, params?: unknown): Promise<ProtocolObject> => {
    const reply = await opened.request(method, params);
    reply.afterResponse?.();
    return reply.result as ProtocolObject;
  };
  await call("initialize", { protocolVersion: 2 });
  const { sessionId } = await call("session/new", { cwd: workspace, mcpServers: [] });
  const sent = (method: string) => client.received(`_otherside/${method}`);
  const states = () =>
    sent("conversation_changed").map((change) => (change.state as ProtocolObject).state);
  return { call, sent, states, sessionId: sessionId as string };
}

describe("ACP spoken conversation against the providers' loopback fakes", () => {
  test("a Codex conversation reaches only the loopback fake, and its work round-trips through the client's prompt", async () => {
    const fake = new FakeVoiceServer();
    process.env.OTHERSIDE_DEVTOOLS_CONFIG = fake.devtoolsConfig(
      mkdtempSync(join(tmpdir(), "codex-voice-acp-")),
    );
    resetDevtoolsForTest();
    await saveFor("codex", {
      accessToken: placeholderAccessToken(3_600),
      refreshToken: "refresh-placeholder",
      accountId: PLACEHOLDER_ACCOUNT_ID,
      expiresAt: Date.now() + 3_600_000,
    });
    const component = new FakeAudioComponent();
    try {
      const { activity } = await watchNetwork(
        async () => {
          const acp = await connect("codex", component, (sessionId) =>
            codexConversationProvider({
              sessionId,
              projectFolder: "/placeholder/project",
              createPeer: (label) =>
                createVoicePeer({ dataChannelLabel: label, hostAddress: "127.0.0.1" }),
            }),
          );
          const started = await acp.call("_otherside/conversation_start", {
            sessionId: acp.sessionId,
          });
          await until(() => acp.states().includes("listening"), "the call going live");
          component.io.speak(tone(48_000, 200));
          await until(() => fake.peer.received >= 10, "microphone audio at the media server");

          fake.send(greetingFrames());
          await until(() => acp.sent("conversation_turn").length === 2, "the greeting turns");
          expect(acp.sent("conversation_turn").map((turn) => [turn.speaker, turn.text])).toEqual([
            ["user", "Hello, there"],
            ["model", "Hi! How are you?"],
          ]);
          expect(acp.sent("conversation_caption").length).toBeGreaterThan(0);

          fake.send(delegationFrames());
          await until(() => acp.sent("conversation_work").length === 1, "the work request");
          const [work] = acp.sent("conversation_work");
          expect(work).toMatchObject({ conversationId: started.conversationId, text: WORK_TEXT });
          await acp.call("session/prompt", {
            sessionId: acp.sessionId,
            prompt: [{ type: "text", text: WORK_TEXT }],
            _meta: { "otherside/voiceWork": work?.workId },
          });
          await until(() => fake.clientFrames.length === 1, "the answer at the voice model");
          expect(fake.clientFrames[0]).toMatchObject({
            type: "delegation.context.append",
            channel: "speakable",
            content: [{ type: "input_text", text: `[COMPLETE] Done: ${WORK_TEXT}` }],
          });

          await acp.call("_otherside/conversation_stop", {
            conversationId: started.conversationId,
          });
          expect(component.io.stopped).toBe(true);
          await until(() => fake.liveSocketClosed, "the live socket closing");
          expect(acp.sent("conversation_ended")).toMatchObject([{ cause: "stopped" }]);
        },
        { admitLoopback: true },
      );
      expect(activity.opened).toEqual([]);
      expect(activity.refused).toEqual([]);
      expect(activity.reached.every(isLoopbackUrl)).toBe(true);
    } finally {
      await fake.stop();
    }
  }, 30_000);

  test("a Gemini conversation takes a speed on its voice stream and half-closes it at the end", async () => {
    const fake = new FakeVoiceService();
    await fake.listen();
    process.env.OTHERSIDE_DEVTOOLS_CONFIG = fake.devtoolsConfig(
      mkdtempSync(join(tmpdir(), "gemini-voice-acp-")),
    );
    resetDevtoolsForTest();
    await saveFor("antigravity", {
      accessToken: "access-placeholder",
      refreshToken: "refresh-placeholder",
      expiresAt: Date.now() + 3_600_000,
      projectId: "project-placeholder",
    });
    fake.onVoiceStream = (stream) => {
      setTimeout(() => stream.send(voiceMessage({ status: { state: "LISTENING" } })), 50);
    };
    const facts: VoiceFacts = {
      enabled: true,
      catalog: { models: [], sorts: [], defaultModelNumber: 0 },
      transcriptionModel: null,
    };
    const component = new FakeAudioComponent();
    try {
      const acp = await connect("antigravity", component, (sessionId) =>
        geminiConversationProvider({
          sessionId,
          projectFolder: "/placeholder/project",
          readFacts: async () => facts,
        }),
      );
      const started = await acp.call("_otherside/conversation_start", {
        sessionId: acp.sessionId,
      });
      expect(started.state).toMatchObject({ speed: 1, provider: { id: "antigravity" } });
      await until(() => acp.states().includes("listening"), "listening");
      const conversationId = started.conversationId;
      expect(
        await acp.call("_otherside/conversation_update", { conversationId, speed: 1.25 }),
      ).toMatchObject({ speed: 1.25 });
      const [stream] = fake.voiceStreams;
      if (!stream) throw new Error("no voice stream was opened");
      await until(() => stream.clientMessages(3).length === 1, "the speed on the stream");
      expect(stream.clientMessages(3)).toEqual([settingsMessage({ playbackSpeed: 1.25 })]);

      await acp.call("_otherside/conversation_stop", { conversationId });
      expect(component.io.stopped).toBe(true);
      await until(() => stream.halfClosed, "the stream half-closing");
    } finally {
      await fake.stop();
    }
  }, 30_000);
});

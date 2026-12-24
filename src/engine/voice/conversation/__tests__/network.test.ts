import { describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { resetDevtoolsForTest } from "@/devtools/config.ts";
import {
  delegationFrames,
  greetingFrames,
} from "@/engine/providers/codex/conversation/__tests__/capture-script.ts";
import {
  FakeVoiceServer,
  PLACEHOLDER_ACCOUNT_ID,
  placeholderAccessToken,
  waitUntil,
} from "@/engine/providers/codex/conversation/__tests__/live-fake.ts";
import { codexConversationProvider } from "@/engine/providers/codex/conversation/call.ts";
import { startConversationAudio } from "@/engine/voice/conversation/audio.ts";
import { startConversation } from "@/engine/voice/conversation/conversation.ts";
import { createVoicePeer } from "@/engine/voice/conversation/peer.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import { FakeAudioComponent, tone } from "./audio-component-fixture.ts";
import { isLoopback, isLoopbackUrl, watchNetwork } from "./network-watch.ts";
import { runPeerLoopback } from "./peer-loopback.ts";

const CONVERSATION_DIRECTORY = join(import.meta.dir, "..");
const CODEX_CONVERSATION_DIRECTORY = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "providers",
  "codex",
  "conversation",
);
const SHARED_VOICE_MODULES = ["@/engine/voice/addon.ts", "@/engine/voice/pcm.ts"];
const SHARED_LEAF_MODULES = [
  "@/kernel/std/errno.ts",
  "@/kernel/std/types/voice-duplex.ts",
  "@/kernel/std/types/audio-device.ts",
];
/** The devices live in the audio process, reached through these modules and its pipes only. */
const AUDIO_PROCESS_MODULES = "@/engine/voice/audio-process/";
const AUDIO_PROCESS_DIRECTORY = join(import.meta.dir, "..", "..", "audio-process");
/** The peer connection is the one module that may use the network, and only through these. */
const PEER_ONLY_IMPORTS = ["node:net", "werift"];
const NETWORK_TOKENS = [
  "fetch(",
  "WebSocket",
  "Bun.connect",
  "Bun.listen",
  "Bun.udpSocket",
  "node:dgram",
  "node:dns",
  "node:http",
  "node:https",
  "node:tls",
  '"ws"',
];

function sourceFiles(): string[] {
  return readdirSync(CONVERSATION_DIRECTORY).filter((name) => name.endsWith(".ts"));
}

function importsOf(source: string): string[] {
  const pattern = /(?:from\s+|import\(\s*|require\(\s*)"([^"]+)"/g;
  return [...source.matchAll(pattern)].map((match) => match[1] ?? "");
}

function localAddresses(): Set<string> {
  const addresses = new Set(["0.0.0.0", "::"]);
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) addresses.add(entry.address);
  }
  return addresses;
}

describe("conversation modules and the network", () => {
  it("import nothing that reaches the network except the peer connection's library", () => {
    const files = sourceFiles();
    expect(files).toContain("peer.ts");
    for (const name of files) {
      const source = readFileSync(join(CONVERSATION_DIRECTORY, name), "utf8");
      for (const specifier of importsOf(source)) {
        const allowed =
          specifier.startsWith("./") ||
          SHARED_VOICE_MODULES.includes(specifier) ||
          SHARED_LEAF_MODULES.includes(specifier) ||
          specifier.startsWith(AUDIO_PROCESS_MODULES) ||
          (name === "peer.ts" && PEER_ONLY_IMPORTS.includes(specifier));
        expect({ name, specifier, allowed }).toEqual({ name, specifier, allowed: true });
      }
      for (const token of NETWORK_TOKENS) {
        expect({ name, token, present: source.includes(token) }).toEqual({
          name,
          token,
          present: false,
        });
      }
    }
    for (const shared of SHARED_VOICE_MODULES) {
      const path = join(CONVERSATION_DIRECTORY, "..", shared.replace("@/engine/voice/", ""));
      expect(
        importsOf(readFileSync(path, "utf8")).filter(
          (specifier) => !specifier.startsWith("./native/"),
        ),
      ).toEqual([]);
    }
    for (const shared of SHARED_LEAF_MODULES) {
      const path = join(import.meta.dir, "../../../../", shared.replace("@/", ""));
      expect(importsOf(readFileSync(path, "utf8"))).toEqual([]);
    }
  });

  it("reach the audio process through its pipes, never the network", () => {
    const files = readdirSync(AUDIO_PROCESS_DIRECTORY).filter((name) => name.endsWith(".ts"));
    expect(files).toContain("supervisor.ts");
    for (const name of files) {
      const source = readFileSync(join(AUDIO_PROCESS_DIRECTORY, name), "utf8");
      for (const token of [...NETWORK_TOKENS, ...PEER_ONLY_IMPORTS]) {
        expect({ name, token, present: source.includes(token) }).toEqual({
          name,
          token,
          present: false,
        });
      }
    }
  });

  it("reach nothing but loopback on any path the pipeline and the peer connection take", async () => {
    const { activity } = await watchNetwork(async () => {
      const component = new FakeAudioComponent({ cancellerAvailable: false });
      const audio = await startConversationAudio(component, {
        outgoing: { encoding: "opus" },
        send: () => {},
        onDeviceFallback: () => {},
        onError: () => {},
        onLost: () => {},
      });
      audio.openMicrophone();
      component.io.speak(tone(48_000, 200));
      audio.receivePcm16(new Uint8Array(960), 24_000);
      audio.dropPlayback();
      audio.close();

      const everyInterface = createVoicePeer({ dataChannelLabel: "events" });
      const offer = await everyInterface.createOffer();
      expect(offer).not.toContain("typ srflx");
      expect(offer).not.toContain("typ relay");
      await everyInterface.close();

      const loopback = await runPeerLoopback();
      expect(loopback.texts).toEqual(["ready"]);
    });
    expect(activity.opened).toEqual([]);
    expect(activity.refused).toEqual([]);
    expect(activity.sentTo.every(isLoopback)).toBe(true);
    expect(activity.lookedUp.every((host) => isIP(host) !== 0)).toBe(true);
    const local = localAddresses();
    expect(activity.boundTo.filter((address) => !local.has(address))).toEqual([]);
  }, 30_000);

  it("let the Codex conversation reach the network only from its call, at its two endpoints", () => {
    const files = readdirSync(CODEX_CONVERSATION_DIRECTORY).filter((name) => name.endsWith(".ts"));
    expect(files).toContain("call.ts");
    for (const name of files.filter((file) => file !== "call.ts")) {
      const source = readFileSync(join(CODEX_CONVERSATION_DIRECTORY, name), "utf8");
      const reaching = [...NETWORK_TOKENS, "fetch("].filter((token) => source.includes(token));
      expect({ name, reaching }).toEqual({ name, reaching: [] });
    }
    const call = readFileSync(join(CODEX_CONVERSATION_DIRECTORY, "call.ts"), "utf8");
    expect(call.match(/fetch\(/g)).toEqual(["fetch("]);
    expect(call).toContain("fetch(voiceCallsUrl(),");
    expect(call.match(/new WsClient\(/g)).toEqual(["new WsClient("]);
    expect(call).toContain("const url = voiceLiveUrl(callId);");
  });

  it("reach nothing but the loopback fake during a whole Codex conversation", async () => {
    const fake = new FakeVoiceServer();
    const previous = process.env.OTHERSIDE_DEVTOOLS_CONFIG;
    process.env.OTHERSIDE_DEVTOOLS_CONFIG = fake.devtoolsConfig(
      mkdtempSync(join(tmpdir(), "codex-voice-network-")),
    );
    resetDevtoolsForTest();
    await saveFor("codex", {
      accessToken: placeholderAccessToken(3_600),
      refreshToken: "refresh-placeholder",
      accountId: PLACEHOLDER_ACCOUNT_ID,
      expiresAt: Date.now() + 3_600_000,
    });
    try {
      const { activity } = await watchNetwork(
        async () => {
          const component = new FakeAudioComponent();
          const conversation = startConversation({
            component,
            provider: codexConversationProvider({
              sessionId: "session-placeholder-network",
              projectFolder: "/placeholder/project",
              model: "gpt-placeholder-coding",
              createPeer: (label) =>
                createVoicePeer({ dataChannelLabel: label, hostAddress: "127.0.0.1" }),
            }),
            delegate: {
              run: async (_request, reply) => reply({ kind: "final", text: "placeholder" }),
            },
            onEvent: () => {},
          });
          await waitUntil(() => conversation.state() === "listening", "the call", 15_000);
          component.io.speak(tone(48_000, 200));
          fake.send([...greetingFrames(), ...delegationFrames()]);
          fake.peer.speak(10);
          await waitUntil(() => fake.clientFrames.length === 1, "the delegation reply");
          await conversation.stop();
        },
        { admitLoopback: true },
      );
      expect(activity.opened).toEqual([]);
      expect(activity.refused).toEqual([]);
      expect(activity.reached.length).toBe(1);
      expect(activity.reached.every(isLoopbackUrl)).toBe(true);
      // The socket library binds its client at import, out of the watch's reach; the fake
      // answering the one upgrade, with the static check above, is what shows where it went.
      expect(fake.upgrades.length).toBe(1);
      expect(activity.sentTo.length).toBeGreaterThan(0);
      expect(activity.sentTo.every(isLoopback)).toBe(true);
      expect(activity.lookedUp.every((host) => isIP(host) !== 0)).toBe(true);
    } finally {
      await fake.stop();
      if (previous === undefined) delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
      else process.env.OTHERSIDE_DEVTOOLS_CONFIG = previous;
      resetDevtoolsForTest();
    }
  }, 30_000);
});

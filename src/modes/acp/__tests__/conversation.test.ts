import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrapLlmApiRegistry, registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { FakeAudioComponent } from "@/engine/voice/conversation/__tests__/audio-component-fixture.ts";
import { loadConfigSync } from "@/kernel/config/config.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { deleteFor, saveFor } from "@/kernel/storage/credentials.ts";
import type { ConversationServices } from "@/modes/acp/conversation.ts";
import { ProtocolError } from "@/modes/acp/protocol/errors.ts";
import type { ProtocolObject } from "@/modes/acp/protocol/types.ts";
import { AcpServer } from "@/modes/acp/server.ts";
import { RecordingClient } from "./settings-client.ts";

const startCwd = process.cwd();
let root = "";
let workspace = "";
let client: RecordingClient;
let server: AcpServer;

/** A fake microphone and speaker; no call is opened here. */
const SERVICES: ConversationServices = {
  component: () => new FakeAudioComponent(),
  provider: async () => {
    throw new Error("no call is opened in this test");
  },
};

beforeAll(() => {
  bootstrapLlmApiRegistry();
  registerAllProviders();
});

afterEach(async () => {
  await server.close();
  await deleteFor("codex");
  process.chdir(startCwd);
  removeScratch(root);
});

afterAll(() => process.chdir(startCwd));

async function call(method: string, params?: unknown): Promise<unknown> {
  return (await server.request(method, params)).result;
}

async function refusal(method: string, params: unknown): Promise<ProtocolError> {
  try {
    await server.request(method, params);
  } catch (error) {
    if (error instanceof ProtocolError) return error;
    throw error;
  }
  throw new Error(`${method} was not refused`);
}

/** A connection with one open session on `provider`, Codex signed in with ChatGPT or not. */
async function openOn(provider: "xai" | "codex", codexSignedIn: boolean): Promise<string> {
  root = mkdtempSync(join(tmpdir(), "fixture-acp-conversation-"));
  workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(configRoot(), { recursive: true });
  writeFileSync(
    join(configRoot(), "settings.json"),
    JSON.stringify({ defaultProvider: provider, defaultModel: "fixture-model" }),
  );
  await saveFor("xai", { accessToken: "fixture", refreshToken: "fixture", expiresAt: 4e12 });
  if (codexSignedIn) {
    await saveFor("codex", {
      accessToken: "fixture",
      refreshToken: "fixture",
      accountId: "fixture-account",
      expiresAt: 4e12,
    });
  }
  process.chdir(workspace);
  client = new RecordingClient();
  server = new AcpServer(client, { conversation: SERVICES });
  await call("initialize", { protocolVersion: 2 });
  const created = (await call("session/new", { cwd: workspace, mcpServers: [] })) as {
    sessionId: string;
  };
  return created.sessionId;
}

const CODEX = { id: "codex", name: "Codex" };
const ANTHROPIC = { id: "anthropic", name: "Anthropic" };
const ANTIGRAVITY = { id: "antigravity", name: "Antigravity" };

describe("ACP spoken conversation provider", () => {
  test("advertises the extension", async () => {
    root = mkdtempSync(join(tmpdir(), "fixture-acp-conversation-"));
    client = new RecordingClient();
    server = new AcpServer(client, { conversation: SERVICES });
    const reply = (await call("initialize", { protocolVersion: 2 })) as ProtocolObject;
    expect(reply.capabilities).toMatchObject({ _meta: { "otherside/conversation": true } });
  });

  test("a session on a provider that holds conversations uses its own", async () => {
    const sessionId = await openOn("codex", true);
    expect(await call("_otherside/conversation_status", { sessionId })).toEqual({
      available: true,
      audio: true,
      provider: CODEX,
      reason: "session",
      controls: { speeds: [] },
    });
    expect(await call("_otherside/conversation_provider", { sessionId })).toEqual({
      provider: CODEX,
      reason: "session",
    });
  });

  test("another provider's session needs a first-time confirmation, refused until it is given", async () => {
    const sessionId = await openOn("xai", true);
    expect(await call("_otherside/conversation_status", { sessionId })).toEqual({
      available: true,
      audio: true,
      confirmation: {
        question:
          "xAI cannot hold a spoken conversation. Use Codex for spoken conversations from now on?",
        candidates: [{ ...CODEX, speeds: [] }],
      },
    });
    const refused = await refusal("_otherside/conversation_provider", { sessionId });
    expect(refused.code).toBe(-32602);
    expect(refused.data).toEqual({
      reason: "confirmationRequired",
      candidates: [{ ...CODEX, speeds: [] }],
    });
    expect(loadConfigSync().jobs?.voiceConversation).toBeUndefined();

    await call("_otherside/settings");
    const seen = client.changes().length;
    expect(
      await call("_otherside/conversation_provider", { sessionId, confirmedProvider: "codex" }),
    ).toEqual({ provider: CODEX, reason: "fallback" });
    expect(loadConfigSync().jobs?.voiceConversation).toEqual(["session", "codex"]);
    const changed = (
      (await client.nextChange(seen)) as { settings: { id: string; uses?: unknown }[] }
    ).settings.find((setting) => setting.id === "job.voiceConversation");
    expect(changed?.uses).toMatchObject({ index: 1, target: { label: "Codex" } });
    expect(await call("_otherside/conversation_status", { sessionId })).toEqual({
      available: true,
      audio: true,
      provider: CODEX,
      reason: "fallback",
      controls: { speeds: [] },
    });
  });

  test("with nothing signed in that can hold one, says who could once signed in", async () => {
    const sessionId = await openOn("xai", false);
    expect(await call("_otherside/conversation_status", { sessionId })).toEqual({
      available: false,
      message: "Spoken conversation needs Anthropic, Antigravity, or Codex signed in.",
      capable: [ANTHROPIC, ANTIGRAVITY, CODEX],
    });
    const refused = await refusal("_otherside/conversation_provider", {
      sessionId,
      confirmedProvider: "codex",
    });
    expect(refused.data).toEqual({
      reason: "unavailable",
      capable: [ANTHROPIC, ANTIGRAVITY, CODEX],
    });
  });
});

import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrapLlmApiRegistry, registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { deleteFor, saveFor } from "@/kernel/storage/credentials.ts";
import { requestedRoute } from "@/modes/acp/complete.ts";
import { ProtocolError } from "@/modes/acp/protocol/errors.ts";
import type { ProtocolObject } from "@/modes/acp/protocol/types.ts";
import { AcpServer } from "@/modes/acp/server.ts";
import { decodeSettings, RecordingClient, stubAudioDevices } from "./settings-client.ts";

const startCwd = process.cwd();
let root = "";
let server: AcpServer;
let client: RecordingClient;

type Lineup = {
  id: string;
  kind: string;
  page: string;
  value: { entry: string; status: string }[];
  uses: { index: number; target?: { route?: string; label: string }; reason: string };
  session: { label: string };
};

async function call(method: string, params?: unknown): Promise<unknown> {
  return (await server.request(method, params)).result;
}

function lineup(list: unknown, id: string): Lineup | undefined {
  return (list as { settings: Lineup[] }).settings.find((setting) => setting.id === id);
}

stubAudioDevices();

beforeAll(() => {
  bootstrapLlmApiRegistry();
  registerAllProviders();
});

async function open(): Promise<ProtocolObject> {
  root = mkdtempSync(join(tmpdir(), "fixture-acp-jobs-"));
  mkdirSync(join(root, "workspace"), { recursive: true });
  mkdirSync(configRoot(), { recursive: true });
  writeFileSync(
    join(configRoot(), "settings.json"),
    JSON.stringify({ defaultProvider: "codex", defaultModel: "gpt-6-astra", voiceProvider: "xai" }),
  );
  await saveFor("codex", { accessToken: "fixture", refreshToken: "fixture", expiresAt: 4e12 });
  process.chdir(join(root, "workspace"));
  client = new RecordingClient();
  server = new AcpServer(client);
  return (await call("initialize", { protocolVersion: 2 })) as ProtocolObject;
}

afterEach(async () => {
  await server.close();
  await deleteFor("codex");
  process.chdir(startCwd);
  removeScratch(root);
});

describe("ACP job settings", () => {
  test("advertises the job lists", async () => {
    const reply = await open();
    expect(reply.capabilities).toMatchObject({ _meta: { "otherside/jobs": true } });
  });

  test("offers no short text row, and completes on the cheapest model of the new session's provider", async () => {
    await open();
    expect(lineup(await call("_otherside/settings"), "job.text")).toBeUndefined();
    const { route } = await requestedRoute({});
    expect(route).toMatchObject({ provider: "codex", model: "gpt-6-luna" });
  });

  test("resolves the job rows for the session the client names", async () => {
    await open();
    const list = await call("_otherside/settings", { anchor: "xai/grok-4.7" });
    expect(lineup(list, "job.imageParsing")?.session.label).toBe("Grok 4.7 · xAI");
    await expect(
      call("_otherside/settings", { anchor: "codex/placeholder-unknown" }),
    ).rejects.toBeInstanceOf(ProtocolError);
  });

  test("describes the pages and each provider's cheapest and strongest model only when asked", async () => {
    await open();
    const plain = (await call("_otherside/settings")) as ProtocolObject;
    expect(Object.keys(plain)).toEqual(["settings"]);
    expect(() => decodeSettings(plain)).not.toThrow();
    const described = (await call("_otherside/settings", { describe: true })) as {
      pages: { id: string; label: string; groups: string[] }[];
      providerModels: { provider: { id: string }; cheapest: { route: string } }[];
    };
    expect(described.pages.map(({ id, label }) => ({ id, label }))).toEqual([
      { id: "routing", label: "Models" },
      { id: "agent", label: "Behaviour" },
      { id: "voice", label: "Voice" },
    ]);
    expect(described.pages[0]?.groups).toEqual(["Overrides", "Agents"]);
    expect(described.pages[2]?.groups).toEqual(["Voice"]);
    expect(
      described.providerModels.find((entry) => entry.provider.id === "codex")?.cheapest.route,
    ).toBe("codex/gpt-6-luna");
  });

  test("saves a job's list in the new key and removes the key that held it", async () => {
    await open();
    await call("_otherside/settings");
    await call("_otherside/settings_update", { id: "job.dictation", value: ["session", "codex"] });
    const file = JSON.parse(readFileSync(join(configRoot(), "settings.json"), "utf8"));
    expect(file.jobs).toEqual({ dictation: ["session", "codex"] });
    expect(file.voiceProvider).toBeUndefined();
    const changed = lineup(await client.nextChange(0), "job.dictation");
    expect(changed?.uses).toMatchObject({ index: 0, target: { label: "Codex" } });
  });

  test("refuses a provider that cannot do the job, naming the setting", async () => {
    await open();
    await expect(
      call("_otherside/settings_update", { id: "job.dictation", value: ["deepseek"] }),
    ).rejects.toMatchObject({
      code: -32602,
      message: "DeepSeek cannot do dictation.",
      data: { setting: "job.dictation" },
    });
  });
});

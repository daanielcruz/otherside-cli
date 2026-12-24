import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { bootstrapLlmApiRegistry, registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { loadConfigSync } from "@/kernel/config/config.ts";
import { stopWatchingSettings } from "@/kernel/config/settings-watch.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { deleteFor, saveFor } from "@/kernel/storage/credentials.ts";
import type { ProtocolObject } from "@/modes/acp/protocol/types.ts";
import { AcpServer } from "@/modes/acp/server.ts";
import { RecordingClient, stubAudioDevices } from "./settings-client.ts";

/** A client built before lineups and pages: it knows three kinds and reads nothing else of a setting. */
const earlierSetting = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("choice"), id: z.string(), value: z.string() }),
  z.object({ kind: z.literal("toggle"), id: z.string(), value: z.boolean() }),
  z.object({ kind: z.literal("text"), id: z.string(), value: z.string() }),
]);
const KNOWN_TO_EARLIER = new Set(["choice", "toggle", "text"]);

function earlierReading(list: unknown): z.infer<typeof earlierSetting>[] {
  const { settings } = z
    .object({ settings: z.array(z.looseObject({ kind: z.string() })) })
    .parse(list);
  return settings
    .filter((setting) => KNOWN_TO_EARLIER.has(setting.kind))
    .map((setting) => earlierSetting.parse(setting));
}

const startCwd = process.cwd();
let root = "";
let client: RecordingClient;
let server: AcpServer;

async function call(method: string, params?: unknown): Promise<unknown> {
  return (await server.request(method, params)).result;
}

function settingIn(list: unknown, id: string): unknown {
  const { settings } = z
    .object({ settings: z.array(z.looseObject({ id: z.string() })) })
    .parse(list);
  return settings.find((setting) => setting.id === id);
}

stubAudioDevices();

beforeAll(() => {
  bootstrapLlmApiRegistry();
  registerAllProviders();
});

async function open(settings: Record<string, unknown> = {}): Promise<void> {
  root = mkdtempSync(join(tmpdir(), "fixture-acp-routing-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(configRoot(), { recursive: true });
  writeFileSync(
    join(configRoot(), "settings.json"),
    JSON.stringify({ defaultProvider: "codex", defaultModel: "gpt-6.1-sol", ...settings }),
  );
  await saveFor("codex", { accessToken: "fixture", refreshToken: "fixture", expiresAt: 4e12 });
  process.chdir(workspace);
  client = new RecordingClient();
  server = new AcpServer(client);
  await call("initialize", { protocolVersion: 2 });
}

afterEach(async () => {
  await server.close();
  await deleteFor("codex");
  process.chdir(startCwd);
  removeScratch(root);
});

afterAll(() => process.chdir(startCwd));

describe("the model new sessions start on over ACP", () => {
  test("is not a setting: the list offers no default model and refuses one, and effort sits on the behaviour page", async () => {
    await open();
    const list = await call("_otherside/settings");
    expect(settingIn(list, "defaultRoute")).toBeUndefined();
    expect(settingIn(list, "effortLevel")).toMatchObject({
      kind: "choice",
      page: "agent",
      value: "default",
    });
    await expect(
      call("_otherside/settings_update", { id: "defaultRoute", value: ["codex/gpt-6-luna"] }),
    ).rejects.toMatchObject({ code: -32602, data: { setting: "defaultRoute" } });
    expect(loadConfigSync()).toMatchObject({
      defaultProvider: "codex",
      defaultModel: "gpt-6.1-sol",
    });
  });

  test("publishes the saved effort in the catalog defaults, not waiting on the file watch", async () => {
    await open();
    stopWatchingSettings();
    await call("_otherside/settings_update", { id: "effortLevel", value: "low" });
    expect(loadConfigSync().effortLevel).toBe("low");
    const catalog = await client.next("_otherside/catalog_changed", 0);
    expect(catalog.defaults).toEqual({ model: "codex/gpt-6.1-sol", effort: "low" });
  });

  test("takes at most 16 entries of at most 256 characters on the wire", async () => {
    await open();
    for (const value of [
      Array.from({ length: 17 }, (_, index) => `codex/fixture-${index}`),
      [`codex/${"x".repeat(256)}`],
      [7],
    ]) {
      await expect(
        call("_otherside/settings_update", { id: "job.imageParsing", value }),
      ).rejects.toMatchObject({ code: -32602, message: "Invalid settings parameters." });
    }
  });
});

describe("a client that knows only choices, toggles and texts", () => {
  test("reads the list it knows, skipping lineups, and changes what it knows", async () => {
    await open();
    const list = (await call("_otherside/settings")) as ProtocolObject;
    const read = earlierReading(list);
    expect(read.map((setting) => setting.id)).not.toContain("defaultRoute");
    expect(read.find((setting) => setting.id === "autoCompact")).toEqual({
      kind: "toggle",
      id: "autoCompact",
      value: true,
    });
    await call("_otherside/settings_update", { id: "autoCompact", value: false });
    await call("_otherside/settings_update", { id: "effortLevel", value: "high" });
    await call("_otherside/settings_update", { id: "language", value: "Fixturese" });
    expect(loadConfigSync()).toMatchObject({
      autoCompact: false,
      effortLevel: "high",
      language: "Fixturese",
    });
    expect(earlierReading(await client.nextChange(0)).length).toBeGreaterThan(0);
  });
});

describe("the backup model over ACP", () => {
  test("is not a setting: the list offers none, refuses one, and an older build's keys stay unread", async () => {
    await open({ fallbackProvider: "codex", fallbackModel: "gpt-6-luna" });
    expect(settingIn(await call("_otherside/settings"), "fallbackRoute")).toBeUndefined();
    await expect(
      call("_otherside/settings_update", { id: "fallbackRoute", value: ["codex/gpt-6-luna"] }),
    ).rejects.toMatchObject({ code: -32602, data: { setting: "fallbackRoute" } });
  });
});

describe("permission mode over ACP", () => {
  test("lists the mode new sessions start in and saves the one chosen", async () => {
    await open({ defaultMode: "default" });
    expect(settingIn(await call("_otherside/settings"), "defaultMode")).toMatchObject({
      kind: "choice",
      page: "agent",
      value: "default",
    });
    await call("_otherside/settings_update", { id: "defaultMode", value: "yolo" });
    expect(loadConfigSync().defaultMode).toBe("yolo");
    expect(settingIn(await client.nextChange(0), "defaultMode")).toMatchObject({ value: "yolo" });
  });

  test("refuses a mode policy does not allow, naming the setting", async () => {
    await open();
    writeFileSync(
      join(configRoot(), "managed-settings.json"),
      JSON.stringify({ defaultMode: "default" }),
    );
    try {
      await expect(
        call("_otherside/settings_update", { id: "defaultMode", value: "yolo" }),
      ).rejects.toMatchObject({
        code: -32602,
        message: "Permission mode can be set to Supervised.",
        data: { setting: "defaultMode" },
      });
      expect(loadConfigSync().defaultMode).not.toBe("yolo");
    } finally {
      rmSync(join(configRoot(), "managed-settings.json"), { force: true });
    }
  });
});

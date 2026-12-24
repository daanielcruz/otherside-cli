import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrapLlmApiRegistry, registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { loadConfigSync } from "@/kernel/config/config.ts";
import { SETTLE_MS } from "@/kernel/config/settings-watch.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { deleteFor, saveFor } from "@/kernel/storage/credentials.ts";
import { ProtocolError } from "@/modes/acp/protocol/errors.ts";
import type { ProtocolObject } from "@/modes/acp/protocol/types.ts";
import { AcpServer } from "@/modes/acp/server.ts";
import type { SessionInventory } from "@/modes/acp/session/index.ts";
import type { OpenSession } from "@/modes/acp/session/types.ts";
import {
  decodeSettings,
  type KnownSetting,
  RecordingClient,
  stubAudioDevices,
} from "./settings-client.ts";

const startCwd = process.cwd();
let root = "";
let workspace = "";
let client: RecordingClient;
let server: AcpServer;

async function call(method: string, params?: unknown): Promise<unknown> {
  return (await server.request(method, params)).result;
}

/** The live handle behind a session id, read the way the server holds it. */
function openSession(sessionId: string): OpenSession {
  return (server as unknown as { sessions: SessionInventory }).sessions.get(sessionId);
}

function find(list: unknown, id: string): KnownSetting | undefined {
  return decodeSettings(list).find((setting) => setting.id === id);
}

const deviceListing = stubAudioDevices();

beforeAll(() => {
  bootstrapLlmApiRegistry();
  registerAllProviders();
});

async function open(version: 1 | 2 = 2): Promise<ProtocolObject> {
  root = mkdtempSync(join(tmpdir(), "fixture-acp-settings-"));
  workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(configRoot(), { recursive: true });
  writeFileSync(
    join(configRoot(), "settings.json"),
    JSON.stringify({ defaultProvider: "xai", defaultModel: "fixture-model" }),
  );
  await saveFor("codex", { accessToken: "fixture", refreshToken: "fixture", expiresAt: 4e12 });
  process.chdir(workspace);
  client = new RecordingClient();
  server = new AcpServer(client);
  return (await call("initialize", { protocolVersion: version })) as ProtocolObject;
}

afterEach(async () => {
  await server.close();
  await deleteFor("codex");
  await deleteFor("minimax");
  process.chdir(startCwd);
  removeScratch(root);
});

afterAll(() => process.chdir(startCwd));

describe("ACP settings extension", () => {
  test.each([1, 2] as const)("advertises the extension on protocol %i", async (version) => {
    const reply = await open(version);
    const capabilities = version === 1 ? reply.agentCapabilities : reply.capabilities;
    expect(capabilities).toMatchObject({ _meta: { "otherside/settings": true } });
  });

  test("lists the settings a client can change, without a session", async () => {
    await open();
    const list = await call("_otherside/settings");
    const settings = decodeSettings(list);
    expect(settings.map((setting) => setting.id)).toEqual([
      "multiProvider",
      "voiceInputDevice",
      "voiceOutputDevice",
      "voiceDuplex",
      "voiceSpeed",
      "defaultMode",
      "effortLevel",
      "autoCompact",
      "showThinkingSummaries",
      "parallelTasks",
      "enableWorkflows",
      "workflowSizeGuideline",
      "outputStyle",
      "language",
    ]);
    expect(find(list, "voiceInputDevice")).toMatchObject({
      id: "voiceInputDevice",
      label: "Microphone",
      group: "Voice",
    });
    expect(find(list, "language")).toEqual({
      id: "language",
      label: "Language",
      group: "Responses",
      page: "agent",
      kind: "text",
      help: "The language replies and dictation use.",
      value: "",
      placeholder: "Default (English)",
    });
    expect(await call("session/list", { cwd: process.cwd() })).toEqual({ sessions: [] });
  });

  test("changes a choice, a toggle and a text, and publishes the new list", async () => {
    await open();
    await call("_otherside/settings");
    expect(
      await call("_otherside/settings_update", { id: "workflowSizeGuideline", value: "small" }),
    ).toEqual({});
    const afterChoice = await client.nextChange(0);
    expect(find(afterChoice, "workflowSizeGuideline")).toMatchObject({ value: "small" });
    expect(loadConfigSync().workflowSizeGuideline).toBe("small");

    await call("_otherside/settings_update", { id: "autoCompact", value: false });
    expect(find(await client.nextChange(1), "autoCompact")).toMatchObject({ value: false });
    expect(loadConfigSync().autoCompact).toBe(false);

    await call("_otherside/settings_update", { id: "language", value: "  Fixturese " });
    expect(find(await client.nextChange(2), "language")).toMatchObject({ value: "Fixturese" });
    expect(loadConfigSync().language).toBe("Fixturese");
  });

  test("saves the output style as the user's own, writing nothing in the agent's directory", async () => {
    await open();
    mkdirSync(join(workspace, ".otherside/output-styles"), { recursive: true });
    writeFileSync(
      join(workspace, ".otherside/output-styles/fixture-project.md"),
      "---\nname: Fixture project\n---\nFixture body",
    );
    const before = readdirSync(workspace, { recursive: true, encoding: "utf8" }).sort();
    const listed = find(await call("_otherside/settings"), "outputStyle");
    expect(listed?.kind === "choice" && listed.options.map((option) => option.value)).not.toContain(
      "Fixture project",
    );
    writeFileSync(
      join(workspace, ".otherside/settings.local.json"),
      JSON.stringify({ outputStyle: "Explanatory" }),
    );
    expect(find(await call("_otherside/settings"), "outputStyle")).toMatchObject({
      value: "default",
    });
    const after = readdirSync(workspace, { recursive: true, encoding: "utf8" }).sort();
    await call("_otherside/settings_update", { id: "outputStyle", value: "Proactive" });
    expect(find(await client.nextChange(0), "outputStyle")).toMatchObject({ value: "Proactive" });
    expect(loadConfigSync().outputStyle).toBe("Proactive");
    expect(readdirSync(workspace, { recursive: true, encoding: "utf8" }).sort()).toEqual(after);
    expect(
      JSON.parse(readFileSync(join(workspace, ".otherside/settings.local.json"), "utf8")),
    ).toEqual({ outputStyle: "Explanatory" });
    expect(after).toEqual([...before, join(".otherside", "settings.local.json")].sort());
  });

  test("leaves the agent's directory untouched when it has no project settings", async () => {
    await open();
    await call("_otherside/settings_update", { id: "outputStyle", value: "Proactive" });
    expect(loadConfigSync().outputStyle).toBe("Proactive");
    expect(readdirSync(workspace)).toEqual([]);
  });

  test("refuses a value that is not offered, naming the setting", async () => {
    await open();
    const refusal = await call("_otherside/settings_update", {
      id: "workflowSizeGuideline",
      value: "huge",
    }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ProtocolError);
    expect(refusal).toMatchObject({
      code: -32602,
      message:
        "Dynamic workflow size can be set to Default (medium), Unrestricted, Small, Medium, Large.",
      data: { setting: "workflowSizeGuideline" },
    });
    for (const [params, setting] of [
      [{ id: "autoCompact", value: "no" }, "autoCompact"],
      [{ id: "language", value: "two\nlines" }, "language"],
      [{ id: "editorMode", value: "vim" }, "editorMode"],
    ] as const) {
      await expect(call("_otherside/settings_update", params)).rejects.toMatchObject({
        code: -32602,
        data: { setting },
      });
    }
    await expect(call("_otherside/settings_update", { id: "autoCompact" })).rejects.toMatchObject({
      code: -32602,
      message: "Invalid settings parameters.",
    });
    expect(loadConfigSync().workflowSizeGuideline).toBeUndefined();
    expect(client.changes()).toEqual([]);
  });

  test("publishes generator choices only for an anchor without native generation", async () => {
    await open();
    const native = await call("_otherside/settings", { anchor: "codex/gpt-6.3-astra" });
    expect(native).toMatchObject({
      settings: expect.arrayContaining([
        expect.objectContaining({ id: "job.imageGeneration", native: "active", fixed: [] }),
      ]),
    });
    await expect(
      call("_otherside/settings_update", { id: "job.imageGeneration", value: ["minimax"] }),
    ).rejects.toMatchObject({ code: -32602, data: { setting: "job.imageGeneration" } });
    await call("_otherside/settings", { anchor: "anthropic/claude-opus-5-5" });
    await saveFor("minimax", { apiKey: "fixture" });
    const generators = (list: unknown) =>
      (list as { settings: { id: string; fixed?: { entry: string }[] }[] }).settings
        .find((setting) => setting.id === "job.imageGeneration")
        ?.fixed?.map((choice) => choice.entry);
    expect(generators(await client.nextChange(0))).toEqual(["codex", "minimax"]);
    await deleteFor("minimax");
    expect(generators(await client.nextChange(1))).toEqual(["codex"]);
  });

  test("publishes a new list when the settings file changes underneath it", async () => {
    await open();
    await call("_otherside/settings");
    const path = join(configRoot(), "settings.json");
    const edit = () =>
      writeFileSync(path, JSON.stringify({ ...loadConfigSync(), multiProvider: true }));
    edit();
    // The system may start reporting on a directory only some time after the watch opens.
    const editing = setInterval(edit, SETTLE_MS * 3);
    try {
      expect(find(await client.nextChange(0), "multiProvider")).toMatchObject({ value: true });
    } finally {
      clearInterval(editing);
    }
  });

  test("lists the audio devices only when the client asks for the list", async () => {
    deviceListing.mockClear().mockResolvedValue({
      inputs: [{ id: "fixture:input", name: "Fixture microphone", isDefault: true }],
      outputs: [],
    });
    try {
      await open();
      await call("_otherside/settings");
      await call("_otherside/settings_update", { id: "voiceInputDevice", value: "fixture:input" });
      await client.nextChange(0);
      const path = join(configRoot(), "settings.json");
      writeFileSync(path, JSON.stringify({ ...loadConfigSync(), multiProvider: true }));
      await client.nextChange(1);
      expect(deviceListing).toHaveBeenCalledTimes(1);
      await call("_otherside/settings");
      expect(deviceListing).toHaveBeenCalledTimes(2);
    } finally {
      deviceListing.mockResolvedValue(null);
    }
  });

  test("applies orchestration to open sessions, and their language follows", async () => {
    await open();
    await saveFor("xai", { accessToken: "fixture", refreshToken: "fixture", expiresAt: 4e12 });
    const created = (await call("session/new", { cwd: workspace, mcpServers: [] })) as {
      sessionId: string;
    };
    await call("_otherside/settings_update", { id: "multiProvider", value: true });
    await call("_otherside/settings_update", { id: "language", value: "Fixturese" });
    const opened = openSession(created.sessionId);
    expect(opened.broker.read().multiProvider).toBe(true);
    const deadline = Date.now() + 3000;
    while (opened.agent.deps.config.language !== "Fixturese" && Date.now() < deadline)
      await Bun.sleep(20);
    expect(opened.agent.deps.config.language).toBe("Fixturese");
    await call("session/close", { sessionId: created.sessionId });
    await deleteFor("xai");
  });

  test("skips a kind the client does not know without rejecting the list", async () => {
    await open();
    const list = (await call("_otherside/settings")) as { settings: { kind: string }[] };
    const extended = {
      settings: [
        ...list.settings,
        {
          id: "fixture.slider",
          label: "Fixture",
          group: "Fixture",
          kind: "fixture-slider",
          value: 3,
        },
      ],
    };
    expect(decodeSettings(extended)).toEqual(decodeSettings(list));
    expect(() =>
      decodeSettings({
        settings: [{ ...list.settings.find((setting) => setting.kind === "toggle"), extra: true }],
      }),
    ).toThrow();
  });

  test("resolves an absent saved audio device to default in ACP without rewriting settings", async () => {
    deviceListing.mockResolvedValue({
      inputs: [{ id: "fixture:builtin-mic", name: "Built-in Microphone", isDefault: true }],
      outputs: [{ id: "fixture:builtin-speaker", name: "Built-in Speakers", isDefault: true }],
    });
    try {
      await open();
      const settingsPath = join(configRoot(), "settings.json");
      writeFileSync(
        settingsPath,
        JSON.stringify({
          ...loadConfigSync(),
          voiceInputDevice: "fixture:absent-mic",
          voiceOutputDevice: "fixture:absent-speaker",
        }),
      );
      const absentList = await call("_otherside/settings");
      expect(find(absentList, "voiceInputDevice")).toMatchObject({
        id: "voiceInputDevice",
        kind: "choice",
        value: "default",
      });
      expect(find(absentList, "voiceInputDevice")).not.toHaveProperty("current");
      expect(find(absentList, "voiceOutputDevice")).toMatchObject({
        id: "voiceOutputDevice",
        kind: "choice",
        value: "default",
      });
      expect(find(absentList, "voiceOutputDevice")).not.toHaveProperty("current");
      expect(loadConfigSync()).toMatchObject({
        voiceInputDevice: "fixture:absent-mic",
        voiceOutputDevice: "fixture:absent-speaker",
      });

      deviceListing.mockResolvedValue({
        inputs: [
          { id: "fixture:builtin-mic", name: "Built-in Microphone", isDefault: true },
          { id: "fixture:absent-mic", name: "Fixture Headset Mic", isDefault: false },
        ],
        outputs: [
          { id: "fixture:builtin-speaker", name: "Built-in Speakers", isDefault: true },
          { id: "fixture:absent-speaker", name: "Fixture Headset Speaker", isDefault: false },
        ],
      });
      const reconnectedList = await call("_otherside/settings");
      expect(find(reconnectedList, "voiceInputDevice")).toMatchObject({
        value: "fixture:absent-mic",
      });
      expect(find(reconnectedList, "voiceOutputDevice")).toMatchObject({
        value: "fixture:absent-speaker",
      });
    } finally {
      deviceListing.mockResolvedValue(null);
    }
  });
});

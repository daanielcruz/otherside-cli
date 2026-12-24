import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrapLlmApiRegistry, registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { deleteFor, saveFor } from "@/kernel/storage/credentials.ts";
import type { ProtocolObject } from "@/modes/acp/protocol/types.ts";
import { AcpServer } from "@/modes/acp/server.ts";
import { decodeSettings, RecordingClient } from "./settings-client.ts";

const MODES = [
  {
    id: "default",
    name: "Supervised",
    description: "Asks before edits and before commands that are not read-only.",
  },
  {
    id: "accept-edits",
    name: "Auto-accept edits",
    description: "Edits project files and runs file commands there; asks before other commands.",
  },
  {
    id: "yolo",
    name: "Yolo",
    description: "Runs everything without asking, except ask rules and risky deletes.",
  },
];

const startCwd = process.cwd();
const savedPolicyDir = process.env.OTHERSIDE_POLICY_DIR;
let root = "";
let workspace = "";
let server: AcpServer;

async function call(method: string, params?: unknown): Promise<ProtocolObject> {
  return (await server.request(method, params)).result as ProtocolObject;
}

function modeOption(response: ProtocolObject): ProtocolObject | undefined {
  const options = Array.isArray(response.configOptions) ? response.configOptions : [];
  return options.find(
    (option): option is ProtocolObject =>
      isRecord(option) && (option.configId ?? option.id) === "mode",
  );
}

beforeAll(() => {
  bootstrapLlmApiRegistry();
  registerAllProviders();
});

async function open(version: 1 | 2): Promise<void> {
  root = mkdtempSync(join(tmpdir(), "fixture-acp-modes-"));
  mkdirSync(join(root, "policy"));
  process.env.OTHERSIDE_POLICY_DIR = join(root, "policy");
  workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(configRoot(), { recursive: true });
  writeFileSync(
    join(configRoot(), "settings.json"),
    JSON.stringify({ defaultProvider: "xai", defaultModel: "fixture-model", defaultMode: "yolo" }),
  );
  await saveFor("xai", { accessToken: "fixture", refreshToken: "fixture", expiresAt: 4e12 });
  process.chdir(workspace);
  server = new AcpServer(new RecordingClient());
  await call("initialize", { protocolVersion: version });
}

afterEach(async () => {
  await server.close();
  if (savedPolicyDir === undefined) delete process.env.OTHERSIDE_POLICY_DIR;
  else process.env.OTHERSIDE_POLICY_DIR = savedPolicyDir;
  await deleteFor("xai");
  process.chdir(startCwd);
  removeScratch(root);
});

afterAll(() => process.chdir(startCwd));

describe("permission modes over ACP", () => {
  test("the declared setting offers the modes in order of escalation, by name", async () => {
    await open(2);
    const setting = decodeSettings(await call("_otherside/settings")).find(
      (entry) => entry.id === "defaultMode",
    );
    expect(setting).toMatchObject({
      label: "Permission mode",
      help: "New sessions start in this mode.",
      value: "yolo",
      options: MODES.map(({ id, name, description }) => ({ value: id, label: name, description })),
    });
  });

  test.each([
    1, 2,
  ] as const)("a v%i session lists every mode by name, in order of escalation", async (version) => {
    await open(version);
    const response = await call("session/new", { cwd: workspace, mcpServers: [] });
    expect(modeOption(response)).toMatchObject({
      name: "Permissions",
      currentValue: "yolo",
      options: MODES.map(({ id, name, description }) => ({ value: id, name, description })),
    });
    if (version === 1)
      expect(response.modes).toEqual({ currentModeId: "yolo", availableModes: MODES });
    else expect(response.modes).toBeUndefined();
  });
});

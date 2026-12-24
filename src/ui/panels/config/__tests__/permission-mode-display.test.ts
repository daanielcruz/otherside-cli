import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register, replaceSnapshot, snapshot } from "@/engine/agents/registry.ts";
import { bootstrapLlmApiRegistry, registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { settingsFor } from "@/engine/settings/index.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import {
  PERMISSION_MODE_DISPLAY,
  PERMISSION_MODES,
  type PermissionMode,
  type PermissionModeDisplay,
} from "@/kernel/std/types/permission-mode.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { deleteFor, saveFor } from "@/kernel/storage/credentials.ts";
import { RecordingClient } from "@/modes/acp/__tests__/settings-client.ts";
import type { ProtocolObject } from "@/modes/acp/protocol/types.ts";
import { AcpServer } from "@/modes/acp/server.ts";
import { type BrokerState, getProcessBroker } from "@/store/app-store/broker.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { permissionChip } from "@/ui/chrome/status/bar-input.ts";
import { createAgentsPanel } from "@/ui/panels/agents/string-view.ts";
import { pageRows } from "@/ui/panels/config/rows.ts";
import { buildGenericOptions } from "@/ui/panels/permission/options.ts";
import { createPermissionsPanel } from "@/ui/panels/permissions/string-view.ts";

const RENAMED: Record<PermissionMode, PermissionModeDisplay> = {
  default: { name: "Fixture Watch", phrase: "fixture watch", description: "Fixture watch text." },
  "accept-edits": {
    name: "Fixture Edits",
    phrase: "fixture edits",
    description: "Fixture edits text.",
  },
  yolo: { name: "Fixture Free", phrase: "fixture free", description: "Fixture free text." },
};

const SESSION: BrokerState = {
  provider: "xai",
  model: "fixture-model",
  effort: null,
  fastMode: false,
  permissionMode: "accept-edits",
  multiProvider: false,
};

const RETURN: KeyEventData = {
  kind: "key",
  name: "return",
  fn: false,
  ctrl: false,
  meta: false,
  shift: false,
  option: false,
  super: false,
  sequence: "\r",
  raw: undefined,
  isPasted: false,
};

const table = PERMISSION_MODE_DISPLAY as Record<PermissionMode, PermissionModeDisplay>;
const shipped = { ...table };
const startCwd = process.cwd();
const savedPolicyDir = process.env.OTHERSIDE_POLICY_DIR;
const agents = snapshot();
const brokerSlice = appStore.getState().engine.broker;
let root = "";
let server: AcpServer | undefined;

function inSession(permissionMode: PermissionMode): BrokerState {
  const state = { ...SESSION, permissionMode };
  dispatch({ type: "engine/setSlice", key: "broker", value: state });
  return state;
}

function rendered(lines: string[]): string {
  return lines.map(stripAnsi).join("\n");
}

async function acpModes(): Promise<{ settings: unknown; session: ProtocolObject }> {
  mkdirSync(configRoot(), { recursive: true });
  writeFileSync(
    join(configRoot(), "settings.json"),
    JSON.stringify({ defaultProvider: "xai", defaultModel: "fixture-model" }),
  );
  await saveFor("xai", { accessToken: "fixture", refreshToken: "fixture", expiresAt: 4e12 });
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  process.chdir(workspace);
  const open = new AcpServer(new RecordingClient());
  server = open;
  const call = async (method: string, params: unknown) =>
    (await open.request(method, params)).result as ProtocolObject;
  await call("initialize", { protocolVersion: 1 });
  return {
    settings: await call("_otherside/settings", {}),
    session: await call("session/new", { cwd: workspace, mcpServers: [] }),
  };
}

beforeAll(() => {
  bootstrapLlmApiRegistry();
  registerAllProviders();
});

beforeEach(() => {
  getProcessBroker()?.release();
  root = mkdtempSync(join(tmpdir(), "fixture-mode-names-"));
  mkdirSync(join(root, "policy"));
  process.env.OTHERSIDE_POLICY_DIR = join(root, "policy");
  Object.assign(table, RENAMED);
});

afterEach(async () => {
  Object.assign(table, shipped);
  if (savedPolicyDir === undefined) delete process.env.OTHERSIDE_POLICY_DIR;
  else process.env.OTHERSIDE_POLICY_DIR = savedPolicyDir;
  await server?.close();
  server = undefined;
  await deleteFor("xai");
  process.chdir(startCwd);
  replaceSnapshot(agents);
  dispatch({ type: "engine/setSlice", key: "broker", value: brokerSlice });
  removeScratch(root);
});

describe("permission mode names", () => {
  test("every place a mode is named reads the one table", async () => {
    const names = PERMISSION_MODES.map((mode) => RENAMED[mode].name);

    const declared = settingsFor({
      config: { ...DEFAULT_CONFIG },
      credentials: null,
      outputStyles: [],
    }).find((setting) => setting.id === "defaultMode");
    expect(declared?.kind === "choice" && declared.options).toEqual(
      PERMISSION_MODES.map((mode) => ({
        value: mode,
        label: RENAMED[mode].name,
        description: RENAMED[mode].description,
      })),
    );

    const row = pageRows("agent", {
      state: inSession("yolo"),
      cfg: { ...DEFAULT_CONFIG },
      credentials: null,
    }).find((entry) => entry.kind === "permission");
    expect(row).toMatchObject({ value: "Fixture Free", choices: names });

    expect(permissionChip(inSession("accept-edits"))?.text).toBe("fixture edits on");
    expect(permissionChip(inSession("yolo"))?.text).toBe("fixture free on");
    expect(permissionChip(inSession("default"))).toBeNull();

    const switchRow = buildGenericOptions({
      pending: { toolName: "Write", rule: "Write(//fixture/project/a.txt)" },
      mcp: null,
      grantLabelWidth: 80,
    }).find((option) => option.kind === "allow_session_edits");
    expect(switchRow?.label).toBe("Yes, and switch to fixture edits for this session (shift+tab)");

    inSession("default");
    expect(rendered(createPermissionsPanel(() => {}).render(80))).toContain("Fixture Watch");

    replaceSnapshot([]);
    register({
      id: "fixture-agent",
      name: "fixture-agent",
      description: "Fixture agent.",
      body: "",
      tools: null,
      disallowedTools: null,
      model: {},
      background: false,
      scope: "user",
      permissionMode: "yolo",
    });
    const agentsPanel = createAgentsPanel(() => {});
    agentsPanel.handleKey(RETURN);
    expect(rendered(agentsPanel.render(80))).toMatch(/Permissions\s+Fixture Free/);

    const acp = await acpModes();
    const listed = (acp.settings as { settings: ProtocolObject[] }).settings.find(
      (setting) => setting.id === "defaultMode",
    );
    expect(listed?.options).toEqual(declared?.kind === "choice" ? declared.options : []);
    const options = Array.isArray(acp.session.configOptions) ? acp.session.configOptions : [];
    const modeOption = options.find((option) => isRecord(option) && option.id === "mode");
    expect(isRecord(modeOption) && modeOption.options).toEqual(
      PERMISSION_MODES.map((mode) => ({
        value: mode,
        name: RENAMED[mode].name,
        description: RENAMED[mode].description,
      })),
    );
    expect(isRecord(acp.session.modes) && acp.session.modes.availableModes).toEqual(
      PERMISSION_MODES.map((mode) => ({
        id: mode,
        name: RENAMED[mode].name,
        description: RENAMED[mode].description,
      })),
    );
  });
});

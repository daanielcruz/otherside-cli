import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveStartupBroker } from "@/boot/startup-broker.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { PermissionMode } from "@/kernel/std/types/permission-mode.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";
import type { CliMode } from "@/modes/args.ts";
import { Broker, type BrokerState, getProcessBroker } from "@/store/app-store/broker.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import {
  cycleStringViewPermissionMode,
  readStringViewBrokerState,
} from "@/ui/chrome/status/string-view-state.ts";

const SESSION: BrokerState = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  effort: "high",
  fastMode: false,
  permissionMode: "accept-edits",
  multiProvider: false,
};

const CATALOG = {
  findModel: (route: { provider: BrokerState["provider"] }) => ({ provider: route.provider }),
  effortLevelsForModel: () => [],
  defaultEffortForModel: () => null,
  defaultModelForProvider: () => SESSION.model,
};

const SIGNED_IN: CredentialsBundle = {
  anthropic: { accessToken: "placeholder", refreshToken: "placeholder", expiresAt: Infinity },
};

const INTERACTIVE: Extract<CliMode, { kind: "interactive" }> = {
  kind: "interactive",
  yolo: false,
  permissionMode: null,
  resumeSessionId: null,
  resumeLatest: false,
  provider: null,
  model: null,
  effort: null,
  thinkingDisplay: null,
  worktree: null,
  tmux: false,
};

let root: string;
let configDir: string;
let policyDir: string;
let projectDir: string;
let savedConfigDir: string | undefined;
let savedPolicyDir: string | undefined;
let initialAppState = appStore.getState();

beforeAll(() => {
  registerAllProviders();
});

beforeEach(() => {
  initialAppState = appStore.getState();
  getProcessBroker()?.release();
  root = mkdtempSync(join(tmpdir(), "otherside-mode-default-"));
  configDir = join(root, "config");
  policyDir = join(root, "policy");
  projectDir = join(root, "project");
  for (const dir of [configDir, policyDir, projectDir]) mkdirSync(dir);
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  savedPolicyDir = process.env.OTHERSIDE_POLICY_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  process.env.OTHERSIDE_POLICY_DIR = policyDir;
  dispatch({ type: "engine/setSlice", key: "broker", value: SESSION });
});

afterEach(async () => {
  await settingsWritten();
  getProcessBroker()?.release();
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  if (savedPolicyDir === undefined) delete process.env.OTHERSIDE_POLICY_DIR;
  else process.env.OTHERSIDE_POLICY_DIR = savedPolicyDir;
  removeScratch(root);
  appStore.setState(() => initialAppState);
});

function settingsWritten(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function settingsFile(): Record<string, unknown> | undefined {
  const path = join(configDir, "settings.json");
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function newSessionMode(mode: Partial<typeof INTERACTIVE> = {}): PermissionMode {
  const { broker } = resolveStartupBroker({
    mode: { ...INTERACTIVE, ...mode },
    cfg: resolveConfig(projectDir),
    allCreds: SIGNED_IN,
    resumeRecords: [],
    isResume: false,
  });
  const permissionMode = broker.read().permissionMode;
  broker.release();
  return permissionMode;
}

describe("the mode a user picks starts new sessions", () => {
  it("steps shift+tab through the modes in order of escalation and back to the first", () => {
    dispatch({
      type: "engine/setSlice",
      key: "broker",
      value: { ...SESSION, permissionMode: "default" },
    });
    expect([1, 2, 3].map(() => cycleStringViewPermissionMode())).toEqual([
      "accept-edits",
      "yolo",
      "default",
    ]);
  });

  it("saves a shift+tab switch so the next new session starts in it", async () => {
    expect(newSessionMode()).toBe("accept-edits");

    expect(cycleStringViewPermissionMode()).toBe("yolo");
    await settingsWritten();

    expect(settingsFile()?.defaultMode).toBe("yolo");
    expect(newSessionMode()).toBe("yolo");
  });

  it("changes the mode on screen before the settings file is written", async () => {
    cycleStringViewPermissionMode();

    expect(readStringViewBrokerState().permissionMode).toBe("yolo");
    expect(settingsFile()).toBeUndefined();
    await settingsWritten();
    expect(settingsFile()?.defaultMode).toBe("yolo");
  });

  it("writes back only the mode, leaving the rest of the file as written", async () => {
    writeFileSync(
      join(configDir, "settings.json"),
      JSON.stringify({ theme: "dark", placeholderUnknownKey: { kept: true } }),
    );

    cycleStringViewPermissionMode();
    await settingsWritten();

    expect(settingsFile()).toEqual({
      theme: "dark",
      placeholderUnknownKey: { kept: true },
      defaultMode: "yolo",
    });
  });

  it("does not save over a default the managed policy sets, and still switches the session", async () => {
    writeFileSync(
      join(configDir, "managed-settings.json"),
      JSON.stringify({ defaultMode: "default" }),
    );

    expect(cycleStringViewPermissionMode()).toBe("yolo");
    await settingsWritten();

    expect(readStringViewBrokerState().permissionMode).toBe("yolo");
    expect(settingsFile()).toBeUndefined();
    expect(newSessionMode()).toBe("default");
  });

  it.each([
    ["--permission-mode", { permissionMode: "yolo" as const }],
    ["--yolo", { yolo: true }],
  ])("does not save a mode the %s launch flag sets", async (_flag, launch) => {
    expect(newSessionMode(launch)).toBe("yolo");
    await settingsWritten();

    expect(settingsFile()).toBeUndefined();
    expect(newSessionMode()).toBe("accept-edits");
  });

  // Resume, rewind, an accept-edits grant from a prompt, a paired device and an ACP
  // client all change the session's mode by dispatching on the broker.
  it("keeps a resumed session's recorded mode without saving it", async () => {
    cycleStringViewPermissionMode();
    await settingsWritten();
    const resumed = new Broker({ ...SESSION, permissionMode: "yolo" }, CATALOG);

    resumed.dispatch({ kind: "set_permission_mode", mode: "default" });
    await settingsWritten();

    expect(readStringViewBrokerState().permissionMode).toBe("default");
    expect(settingsFile()?.defaultMode).toBe("yolo");
    resumed.release();
  });

  it("does not save a mode code sets on the session", async () => {
    const live = new Broker(SESSION, CATALOG);

    live.dispatch({ kind: "set_permission_mode", mode: "default" });
    live.dispatch({ kind: "cycle_permission_mode" });
    await settingsWritten();

    expect(live.read().permissionMode).toBe("accept-edits");
    expect(settingsFile()).toBeUndefined();
    live.release();
  });
});

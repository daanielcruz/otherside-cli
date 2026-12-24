import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { type BrokerState, getProcessBroker } from "@/store/app-store/broker.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { readStringViewBrokerState } from "@/ui/chrome/status/string-view-state.ts";
import * as rows from "../rows.ts";
import { createConfigPanel } from "../string-view.ts";

const SESSION: BrokerState = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  effort: "high",
  fastMode: false,
  permissionMode: "accept-edits",
  multiProvider: false,
};

const key = (name: string): KeyEventData => ({
  kind: "key",
  name,
  fn: false,
  ctrl: false,
  meta: false,
  shift: false,
  option: false,
  super: false,
  sequence: undefined,
  raw: undefined,
  isPasted: false,
});

let root: string;
let configDir: string;
let savedConfigDir: string | undefined;
let savedPolicyDir: string | undefined;
let initialAppState = appStore.getState();
let rowList: ReturnType<typeof spyOn<typeof rows, "rowsFor">>;

beforeEach(() => {
  initialAppState = appStore.getState();
  getProcessBroker()?.release();
  root = mkdtempSync(join(tmpdir(), "otherside-config-mode-"));
  configDir = join(root, "config");
  mkdirSync(configDir);
  mkdirSync(join(root, "policy"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  savedPolicyDir = process.env.OTHERSIDE_POLICY_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  process.env.OTHERSIDE_POLICY_DIR = join(root, "policy");
  dispatch({ type: "engine/setSlice", key: "broker", value: SESSION });
  rowList = spyOn(rows, "rowsFor").mockReturnValue([
    { label: "Default permission mode", kind: "permission" },
  ]);
});

afterEach(async () => {
  await settingsWritten();
  rowList.mockRestore();
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  if (savedPolicyDir === undefined) delete process.env.OTHERSIDE_POLICY_DIR;
  else process.env.OTHERSIDE_POLICY_DIR = savedPolicyDir;
  removeScratch(root);
  appStore.setState(() => initialAppState);
});

function stepPermissionRow(): void {
  const panel = createConfigPanel(() => {});
  panel.handleKey(key("down"));
  panel.handleKey(key("right"));
}

function settingsWritten(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function savedDefaultMode(): unknown {
  const path = join(configDir, "settings.json");
  if (!existsSync(path)) return undefined;
  return (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>).defaultMode;
}

describe("config panel permission mode", () => {
  it("switches the session at once and saves the mode after the key", async () => {
    stepPermissionRow();

    expect(readStringViewBrokerState().permissionMode).toBe("yolo");
    expect(savedDefaultMode()).toBeUndefined();
    await settingsWritten();
    expect(savedDefaultMode()).toBe("yolo");
  });

  it("does not save over a default the managed policy sets", async () => {
    writeFileSync(
      join(configDir, "managed-settings.json"),
      JSON.stringify({ defaultMode: "default" }),
    );

    stepPermissionRow();
    await settingsWritten();

    expect(readStringViewBrokerState().permissionMode).toBe("yolo");
    expect(savedDefaultMode()).toBeUndefined();
  });
});

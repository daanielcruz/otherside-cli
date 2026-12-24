import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as deviceListingModule from "@/engine/voice/conversation/device-listing.ts";
import { loadConfigSync } from "@/kernel/config/config.ts";
import {
  type IsolatedTestEnv,
  isolateTestEnv,
  restoreEnvVar,
} from "@/kernel/std/testing/isolate-env.ts";
import type { AudioDeviceList } from "@/kernel/std/types/audio-device.ts";
import { type BrokerState, getProcessBroker } from "@/store/app-store/broker.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { createConfigPanel } from "../string-view.ts";

const WIDTH = 100;
const SESSION: BrokerState = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  effort: "high",
  fastMode: false,
  permissionMode: "default",
  multiProvider: false,
};

const CONNECTED_DEVICES: AudioDeviceList = {
  inputs: [
    { id: "fixture:builtin-mic", name: "Built-in Microphone", isDefault: true },
    { id: "fixture:usb-mic", name: "USB Microphone", isDefault: false },
  ],
  outputs: [
    { id: "fixture:builtin-speaker", name: "Built-in Speakers", isDefault: true },
    { id: "fixture:usb-speaker", name: "USB Speakers", isDefault: false },
  ],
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

let env: IsolatedTestEnv;
let savedPolicyDir: string | undefined;
let initialAppState = appStore.getState();
let deviceListing: ReturnType<typeof spyOn<typeof deviceListingModule, "listConversationDevices">>;
let recentDevices: ReturnType<
  typeof spyOn<typeof deviceListingModule, "recentConversationDevices">
>;

beforeEach(() => {
  env = isolateTestEnv({ prefix: "otherside-voice-devices-" });
  mkdirSync(env.configDir, { recursive: true });
  const policyDir = join(env.root, "policy");
  mkdirSync(policyDir, { recursive: true });
  savedPolicyDir = process.env.OTHERSIDE_POLICY_DIR;
  process.env.OTHERSIDE_POLICY_DIR = policyDir;

  deviceListing = spyOn(deviceListingModule, "listConversationDevices").mockResolvedValue(
    CONNECTED_DEVICES,
  );
  recentDevices = spyOn(deviceListingModule, "recentConversationDevices").mockReturnValue(null);

  initialAppState = appStore.getState();
  getProcessBroker()?.release();
  dispatch({ type: "engine/setSlice", key: "broker", value: SESSION });
});

function settingsWritten(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(async () => {
  await settingsWritten();
  deviceListing.mockRestore();
  recentDevices.mockRestore();
  restoreEnvVar("OTHERSIDE_POLICY_DIR", savedPolicyDir);
  appStore.setState(() => initialAppState);
  env.restore();
});

function writeSettings(data: Record<string, unknown>): string {
  const path = join(env.configDir, "settings.json");
  writeFileSync(path, JSON.stringify(data, null, 2));
  return path;
}

function openVoicePanel(): { panel: StringViewPanel; render: () => string[] } {
  const panel = createConfigPanel(() => {}, { initialTab: "voice" });
  panel.mount?.({
    requestRender: () => {},
    terminalRows: () => 40,
    pushFocus: () => {},
    popFocus: () => {},
  });
  return {
    panel,
    render: () => panel.render(WIDTH).map(stripAnsi),
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Bun.sleep(10);
}

function cursorRow(render: () => string[]): string {
  return render().find((line) => line.startsWith("  ❯ ")) ?? "";
}

function focusRow(panel: StringViewPanel, render: () => string[], label: string): void {
  for (let guard = 0; guard < 20 && !cursorRow(render).includes(label); guard++) {
    panel.handleKey(key("down"));
  }
  expect(cursorRow(render)).toContain(label);
}

describe("Voice page audio device resolution", () => {
  it("shows System default for absent saved devices and leaves the settings file unchanged", async () => {
    const settingsPath = writeSettings({
      voiceInputDevice: "fixture:absent-mic",
      voiceOutputDevice: "fixture:absent-speaker",
    });
    const before = readFileSync(settingsPath, "utf8");

    const { panel, render } = openVoicePanel();
    render();
    await flushMicrotasks();
    const lines = render();
    const micLine = lines.find((line) => line.includes("Microphone"));
    const speakerLine = lines.find((line) => line.includes("Conversation speaker"));

    expect(micLine).toContain("System default");
    expect(speakerLine).toContain("System default");
    expect(lines.join("\n")).not.toContain("not connected");

    await settingsWritten();
    expect(readFileSync(settingsPath, "utf8")).toBe(before);
    panel.unmount?.();
  });

  it("does not resolve to default while listing is loading or when listing fails", async () => {
    writeSettings({
      voiceInputDevice: "fixture:absent-mic",
      voiceOutputDevice: "fixture:absent-speaker",
    });
    const pending = Promise.withResolvers<AudioDeviceList | null>();
    deviceListing.mockReturnValue(pending.promise);

    const { panel, render } = openVoicePanel();
    const loadingLines = render();
    expect(loadingLines.find((line) => line.includes("Microphone"))).toContain("Listing devices");
    expect(loadingLines.find((line) => line.includes("Conversation speaker"))).toContain(
      "Listing devices",
    );

    pending.resolve(null);
    await flushMicrotasks();
    const failedLines = render();
    expect(failedLines.find((line) => line.includes("Microphone"))).toContain("Saved device");
    expect(failedLines.find((line) => line.includes("Conversation speaker"))).toContain(
      "Saved device",
    );
    expect(failedLines.join("\n")).not.toContain("not connected");
    expect(failedLines.join("\n")).not.toContain("System default");
    panel.unmount?.();
  });

  it("steps from System default with arrow keys when the saved device is absent and saves the choice", async () => {
    writeSettings({
      voiceInputDevice: "fixture:absent-mic",
      voiceOutputDevice: "fixture:absent-speaker",
    });

    const { panel, render } = openVoicePanel();
    render();
    await flushMicrotasks();
    render();

    // Move focus from search into the list, navigate to Microphone, and step right from System default.
    panel.handleKey(key("return"));
    focusRow(panel, render, "Microphone");
    expect(cursorRow(render)).toContain("System default");
    panel.handleKey(key("right"));
    await settingsWritten();

    expect(loadConfigSync().voiceInputDevice).toBe("fixture:builtin-mic");
    expect(cursorRow(render)).toContain("Built-in Microphone");

    // Step down to Conversation speaker (also absent -> System default) and step left to wrap.
    focusRow(panel, render, "Conversation speaker");
    expect(cursorRow(render)).toContain("System default");
    panel.handleKey(key("left"));
    await settingsWritten();

    expect(loadConfigSync().voiceOutputDevice).toBe("fixture:usb-speaker");
    expect(cursorRow(render)).toContain("USB Speakers");
    panel.unmount?.();
  });

  it("applies the saved device again when it reconnects on a later open", async () => {
    writeSettings({
      voiceInputDevice: "fixture:headset-mic",
    });

    const first = openVoicePanel();
    first.render();
    await flushMicrotasks();
    expect(first.render().find((line) => line.includes("Microphone"))).toContain("System default");
    first.panel.unmount?.();

    deviceListing.mockResolvedValue({
      ...CONNECTED_DEVICES,
      inputs: [
        ...CONNECTED_DEVICES.inputs,
        { id: "fixture:headset-mic", name: "Headset Microphone", isDefault: false },
      ],
    });
    const second = openVoicePanel();
    second.render();
    await flushMicrotasks();
    expect(second.render().find((line) => line.includes("Microphone"))).toContain(
      "Headset Microphone",
    );
    second.panel.unmount?.();
  });
});

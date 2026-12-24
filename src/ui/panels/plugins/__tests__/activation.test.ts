import { afterEach, describe, expect, it } from "bun:test";
import { getSnapshot, markNeedsRefresh } from "@/engine/plugins/state.ts";
import { getTranscriptEntries, transcriptActions } from "@/store/transcript/index.ts";
import { onSubmitRef, runningRef } from "@/store/turn-run/index.ts";
import {
  activateInstalledPlugins,
  activationSuffix,
  reloadStagedChanges,
} from "@/ui/panels/plugins/activation.ts";

const submitted: string[] = [];
const previousSubmit = onSubmitRef.current;
const previousNeedsRefresh = getSnapshot().needsRefresh;

function captureSubmissions(): void {
  submitted.length = 0;
  runningRef.current = false;
  transcriptActions.clear();
  onSubmitRef.current = async (text) => {
    submitted.push(text);
  };
}

afterEach(() => {
  onSubmitRef.current = previousSubmit;
  runningRef.current = false;
  markNeedsRefresh(previousNeedsRefresh);
  transcriptActions.clear();
});

describe("plugin changes staged in the panel", () => {
  it("run /reload as if typed when the panel closes", async () => {
    captureSubmissions();
    markNeedsRefresh(true);

    reloadStagedChanges();
    await Promise.resolve();

    expect(submitted).toEqual(["/reload"]);
    expect(getTranscriptEntries()).toHaveLength(0);
  });

  it("queue /reload behind a turn in flight and say so under /plugins", async () => {
    captureSubmissions();
    markNeedsRefresh(true);
    runningRef.current = true;

    reloadStagedChanges();
    await Promise.resolve();

    expect(submitted).toEqual(["/reload"]);
    expect(getTranscriptEntries().map((entry) => entry.text)).toEqual([
      "/plugins",
      "Plugin changes apply when the current response finishes (/reload is queued).",
    ]);
  });

  it("leave nothing to do when nothing changed", async () => {
    captureSubmissions();
    markNeedsRefresh(false);

    reloadStagedChanges();
    await Promise.resolve();

    expect(submitted).toEqual([]);
  });
});

describe("activating a fresh install", () => {
  it("waits for the panel to close while a turn is in flight", async () => {
    runningRef.current = true;
    const activation = await activateInstalledPlugins();

    expect(activation).toBe("reload-required");
    expect(activationSuffix(activation)).toBe("Run /reload to apply.");
    expect(activationSuffix("activated")).toBe("Plugin is now active.");
  });
});

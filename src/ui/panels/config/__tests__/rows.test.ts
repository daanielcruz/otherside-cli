import { beforeAll, describe, expect, it } from "bun:test";
import { windowPreferences } from "@/engine/computer-use/routes.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import {
  applySettingPatch,
  settingChange,
  workflowSizeGuidelineDescription,
} from "@/engine/settings/index.ts";
import {
  DEFAULT_CONFIG,
  type UserConfig,
  WORKFLOW_SIZE_CLASSES as WORKFLOW_SIZE_CLASS_OPTIONS,
} from "@/kernel/config/config.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";
import type { BrokerState } from "@/store/app-store/broker.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { readStringViewBrokerState } from "@/ui/chrome/status/string-view-state.ts";
import { Glyph } from "@/ui/theme/theme.ts";
import { steppedSettingChange, steppedTerminalConfig } from "../row-actions.ts";
import {
  configSettingsContext,
  cycle,
  editorModeDescription,
  pageRows,
  providerCredentialDisplay,
  rowsFor,
  terminalRows,
} from "../rows.ts";
import { createConfigPanel } from "../string-view.ts";
import { stepWindowRole, windowRows } from "../window-roles.ts";

const state: BrokerState = {
  provider: "anthropic",
  model: "claude-sonnet-4-5",
  effort: null,
  fastMode: false,
  permissionMode: "default",
  multiProvider: false,
};

beforeAll(registerAllProviders);

/** One step on a settings row, as the panel takes it. */
function stepped(
  id: string,
  cfg: UserConfig,
  credentials: CredentialsBundle | null,
  direction: number,
): UserConfig {
  const change = steppedSettingChange(
    configSettingsContext({ state, cfg, credentials }),
    id,
    direction,
  );
  const next = { ...cfg };
  if (change) applySettingPatch(next, change.patch);
  return next;
}

/** Every settings row the panel lists, page after page. */
function settingsRows(
  current: BrokerState,
  cfg: UserConfig,
  credentials: CredentialsBundle | null,
) {
  return [
    ...pageRows("routing", { state: current, cfg, credentials }),
    ...pageRows("agent", { state: current, cfg, credentials }),
    ...pageRows("voice", { state: current, cfg, credentials }),
    ...terminalRows(cfg),
  ];
}

describe("workflow size guideline config row", () => {
  it("shows every value in the approved order with advisory descriptions", () => {
    expect(WORKFLOW_SIZE_CLASS_OPTIONS).toEqual(["unrestricted", "small", "medium", "large"]);
    expect(WORKFLOW_SIZE_CLASS_OPTIONS.map(workflowSizeGuidelineDescription)).toEqual([
      "No advisory workflow-size target.",
      "Advisory target: keep workflows under 5 agents.",
      "Advisory target: keep workflows under 15 agents.",
      "Advisory target: keep workflows under 50 agents.",
    ]);
    expect(workflowSizeGuidelineDescription(undefined)).toBe(
      "Default advisory target: keep workflows under 15 agents.",
    );
    expect(
      settingsRows(state, DEFAULT_CONFIG, null).find((row) => row.id === "workflowSizeGuideline"),
    ).toMatchObject({
      label: "Dynamic workflow size",
      value: "Default (medium)",
      kind: "workflowSizeGuideline",
    });
  });

  it("cycles through every value in both directions", () => {
    expect(cycle(WORKFLOW_SIZE_CLASS_OPTIONS, "unrestricted", 1)).toBe("small");
    expect(cycle(WORKFLOW_SIZE_CLASS_OPTIONS, "large", 1)).toBe("unrestricted");
    expect(cycle(WORKFLOW_SIZE_CLASS_OPTIONS, "unrestricted", -1)).toBe("large");
  });
});

describe("Multi-provider config row", () => {
  it("is off by default and names what each state lets agents use", () => {
    const expected = [
      [false, "disabled", "Agents use models from the current provider only."],
      [true, "enabled", "Agents can select any available provider and model."],
    ] as const;
    for (const [multiProvider, value, description] of expected) {
      const row = settingsRows({ ...state, multiProvider }, DEFAULT_CONFIG, null).find(
        (candidate) => candidate.id === "multiProvider",
      );
      expect(row).toMatchObject({ label: "Multi-provider", value, kind: "bool", description });
    }
  });

  it("toggles in place, either arrow direction", () => {
    for (const direction of [1, -1]) {
      const change = steppedSettingChange(
        configSettingsContext({ state, cfg: DEFAULT_CONFIG, credentials: null }),
        "multiProvider",
        direction,
      );
      expect(change).toMatchObject({
        patch: { multiProvider: true },
        effect: { kind: "multiProvider", enabled: true },
      });
    }
  });
});

describe("language config rows", () => {
  it("uses the general language row without a separate dictation row", () => {
    const rows = settingsRows(state, { ...DEFAULT_CONFIG, language: "Japanese" }, null);

    expect(rows.find((row) => row.kind === "language")).toMatchObject({
      label: "Language",
      value: "Japanese",
      kind: "language",
    });
    expect(rows.some((row) => row.id === "dictationLanguage")).toBe(false);
    expect(rows.some((row) => row.label === "Dictation language")).toBe(false);
  });
});

describe("config panel list window", () => {
  it("moves the visible settings window with the selected row", () => {
    const panel = createConfigPanel(() => {});
    const down = {
      kind: "key" as const,
      fn: false,
      name: "down",
      ctrl: false,
      meta: false,
      shift: false,
      option: false,
      super: false,
      sequence: undefined,
      raw: undefined,
      isPasted: false,
    };

    const initial = panel.render(80).map(stripAnsi);
    expect(initial.some((line) => line.includes("more below"))).toBe(true);

    const rows = pageRows("routing", {
      state: readStringViewBrokerState(),
      cfg: DEFAULT_CONFIG,
      credentials: null,
    });
    const target = rows.find((row) => row.settingId === "job.webSearch");
    if (!target?.value) throw new Error("Expected a web search value");
    const selected = (line: string) => line.trimStart().startsWith(Glyph.chevron + target.label);
    let afterMoving = initial;
    for (let step = 0; step < rows.length; step++) {
      panel.handleKey(down);
      afterMoving = panel.render(80).map(stripAnsi);
      if (afterMoving.some(selected)) break;
    }
    expect(afterMoving.find(selected)).toContain(target.value);
    expect(afterMoving.some((line) => line.includes("more above"))).toBe(true);
    expect(afterMoving.some((line) => line.includes("more below"))).toBe(true);
  });
});

describe("job rows", () => {
  const signedIn = {
    codex: { accessToken: "fixture", refreshToken: "fixture", expiresAt: 1 },
  } as unknown as CredentialsBundle;

  it("show the model or provider that runs now and how it was chosen", () => {
    const rows = settingsRows(state, DEFAULT_CONFIG, signedIn);
    expect(rows.find((row) => row.settingId === "job.imageParsing")).toMatchObject({
      label: "Reading images",
      kind: "readonly",
      value: "claude-sonnet-4-5 · Anthropic",
      description: "native",
    });
    expect(rows.some((row) => row.label === "Titles and short text")).toBe(false);
    expect(rows.find((row) => row.settingId === "job.imageGeneration")).toMatchObject({
      value: "Off",
      description: "same as the session; Anthropic has no image generation.",
    });
  });

  it("step their first choice through what the job can take, keeping the backups behind it", () => {
    const cfg = { ...DEFAULT_CONFIG, jobs: { dictation: ["session", "codex"] } };
    const next = stepped("job.dictation", cfg, signedIn, 1);
    expect(next.jobs?.dictation).toEqual(["codex"]);
    const back = stepped("job.dictation", next, signedIn, 1);
    expect(back.jobs?.dictation).toEqual([]);
  });

  it("never step voice conversation to off: it always needs a provider", () => {
    const row = settingsRows(state, DEFAULT_CONFIG, signedIn).find(
      (candidate) => candidate.settingId === "job.voiceConversation",
    );
    expect(row?.label).toBe("Voice conversation");
    expect(row?.value).toBe("Default");
    expect(row?.description).toBe("same as the session");
    expect(row?.choices).not.toContain("Off");
  });

  it("can turn the native generator back on without allowing a different provider", () => {
    const current = { ...state, provider: "codex" as const, model: "gpt-6.3-astra" };
    const cfg: UserConfig = {
      ...DEFAULT_CONFIG,
      jobs: { imageGeneration: [], webSearch: ["duckduckgo"] },
    };
    const ctx = configSettingsContext({ state: current, cfg, credentials: signedIn });
    const id = "job.imageGeneration";
    const generator = () => settingsRows(current, cfg, signedIn).find((item) => item.id === id);
    expect(generator()).toMatchObject({ value: "Off", choices: ["Same as the session", "Off"] });
    expect(settingChange(ctx, id, ["minimax"])).toBeInstanceOf(Error);
    const change = steppedSettingChange(ctx, id, 1);
    if (!change) throw new Error("Expected native generation to be available");
    applySettingPatch(cfg, change.patch);
    expect(generator()).toMatchObject({ kind: "readonly", value: "Codex" });
    expect(cfg.jobs).toEqual({ webSearch: ["duckduckgo"] });
  });

  it("write the jobs key in place of the key that held the job", () => {
    const cfg = { ...DEFAULT_CONFIG, imageGenProvider: "off" as const };
    const next = stepped("job.imageGeneration", cfg, signedIn, 1);
    expect(next.imageGenProvider).toBeUndefined();
    expect(next.jobs?.imageGeneration).toEqual(["session"]);
  });
});

describe("Computer Use model rows", () => {
  it("keeps the selected risk checker when changing the executor effort", () => {
    const executor = { provider: "anthropic", model: "claude-opus-5-5" };
    const decider = { provider: "codex", model: "gpt-6-luna" };
    const cfg = { ...DEFAULT_CONFIG, computerUse: { executor, decider } };
    const [row] = windowRows(cfg);
    if (!row) throw new Error("Expected a Computer Use executor row");

    const next = stepWindowRole(cfg, row, 1);
    expect(next.computerUse).toEqual({ executor: { ...executor, effort: "low" }, decider });
    expect(stepWindowRole(next, row, -1).computerUse).toEqual(cfg.computerUse);
  });
});

describe("pages", () => {
  it("put each group under its heading, models first, then behaviour, then the terminal's own rows", () => {
    const labels = (rows: { label: string }[]) => rows.map((row) => row.label).filter(Boolean);
    const models = labels(
      rowsFor({ tab: "models", state, cfg: DEFAULT_CONFIG, version: "0", credentials: null }),
    );
    expect(models).toEqual([
      "Overrides",
      "Reading images",
      "Generating images",
      "Web search",
      "Subagents",
      "Multi-provider",
      ...(process.platform === "darwin" ? ["Computer Use executor"] : []),
    ]);
    const behaviour = labels(
      rowsFor({ tab: "behaviour", state, cfg: DEFAULT_CONFIG, version: "0", credentials: null }),
    );
    expect(behaviour.slice(0, 5)).toEqual([
      "Permissions",
      "Default permission mode",
      "Conversation",
      "Effort",
      "Auto-compact",
    ]);
    expect(
      labels(
        rowsFor({ tab: "voice", state, cfg: DEFAULT_CONFIG, version: "0", credentials: null }),
      ),
    ).toEqual([
      "Voice",
      "Dictation",
      "Voice conversation",
      "Microphone",
      "Conversation speaker",
      "Conversation turn-taking",
      "Speaking speed",
      "Spoken language",
    ]);
    expect(
      labels(
        rowsFor({ tab: "terminal", state, cfg: DEFAULT_CONFIG, version: "0", credentials: null }),
      ),
    ).toEqual(["Show tips", "Verbose output", "Editor mode", "Local notifications"]);
  });
});

describe("transcript view config rows", () => {
  it("offers thinking summaries, verbose output, and startup view mode with defaults", () => {
    const rows = settingsRows(state, DEFAULT_CONFIG, null);
    expect(rows.find((row) => row.id === "showThinkingSummaries")).toMatchObject({
      label: "Thinking summaries",
      value: "true",
      kind: "bool",
    });
    expect(rows.find((row) => row.id === "verbose")).toMatchObject({
      label: "Verbose output",
      value: "false",
      kind: "bool",
    });
  });

  it("reflects persisted values", () => {
    const rows = settingsRows(
      state,
      { ...DEFAULT_CONFIG, showThinkingSummaries: false, verbose: true },
      null,
    );
    expect(rows.find((row) => row.id === "showThinkingSummaries")?.value).toBe("false");
    expect(rows.find((row) => row.id === "verbose")?.value).toBe("true");
  });
});

describe("editor mode config row", () => {
  it("offers the setting with the shipped default in force", () => {
    expect(
      settingsRows(state, DEFAULT_CONFIG, null).find((row) => row.id === "editorMode"),
    ).toMatchObject({
      label: "Editor mode",
      value: "normal",
      kind: "bool",
    });
  });

  it("names the mode in force once it is chosen", () => {
    const rows = settingsRows(state, { ...DEFAULT_CONFIG, editorMode: "vim" }, null);

    expect(rows.find((row) => row.id === "editorMode")?.value).toBe("vim");
  });

  // The prompt resolves the mode once when it is built, so a row that promised an
  // immediate change would be lying about what the reader just did.
  it("says when a change starts applying", () => {
    expect(editorModeDescription("vim")).toContain("Takes effect from the next session.");
    expect(editorModeDescription("normal")).toContain("Takes effect from the next session.");
    expect(editorModeDescription("vim")).toContain("Modal editing");
  });

  it("flips between the two modes and back", () => {
    const toVim = steppedTerminalConfig(DEFAULT_CONFIG, "editorMode", 1);
    expect(toVim?.cfg.editorMode).toBe("vim");

    const backToNormal = steppedTerminalConfig(toVim?.cfg ?? DEFAULT_CONFIG, "editorMode", 1);
    expect(backToNormal?.cfg.editorMode).toBe("normal");
  });
});

describe("output style config row", () => {
  it("saves the choice in the session directory's local settings", () => {
    const styles = [{ value: "Proactive", label: "Proactive", description: "Fixture" }];
    const change = settingChange(
      configSettingsContext({ state, cfg: DEFAULT_CONFIG, credentials: null }, styles),
      "outputStyle",
      "Proactive",
    );
    expect(change).toMatchObject({
      patch: { outputStyle: "Proactive" },
      scope: { kind: "local", directory: process.cwd() },
    });
  });
});

describe("Google Cloud provider row", () => {
  it("names the gcloud project, or the Gemini API key masked", () => {
    expect(providerCredentialDisplay("google-cloud", {}).value).toBe("not configured");
    expect(
      providerCredentialDisplay("google-cloud", {
        "google-cloud": { project: "sample-project", account: "fixture@example.org" },
      }).value,
    ).toBe("project sample-project");
    const key = providerCredentialDisplay("google-cloud", {
      "google-cloud": { apiKey: "test-gemini-key" },
    });
    expect(key.value).toStartWith("Gemini API key ");
    expect(key.value).not.toContain("test-gemini-key");
  });
});

it("treats a legacy saved gemini engine as the saved session executor", () => {
  const preferences = {
    engine: "gemini",
    executor: { provider: "anthropic", model: "claude-haiku-5-5" },
  };
  const cfg = { ...DEFAULT_CONFIG, computerUse: preferences };
  const rows = windowRows(cfg);
  expect(rows).toHaveLength(2);
  expect(rows[0]?.value).toBe("anthropic/claude-haiku-5-5");
});

it("shows the realtime engine's route and steps back to the saved executor", () => {
  const preferences = {
    engine: "realtime",
    mode: "background",
    executor: { provider: "anthropic", model: "claude-haiku-5-5" },
  };
  const cfg = { ...DEFAULT_CONFIG, computerUse: preferences };
  const rows = windowRows(cfg);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.value).toBe("codex/sd-fast");
  for (const direction of [-1, 1]) {
    const restored = stepWindowRole(cfg, rows[0]!, direction);
    expect(restored.computerUse).toEqual({
      executor: preferences.executor,
      engine: "default",
    });
    const stepped = stepWindowRole(restored, rows[0]!, direction);
    expect(windowPreferences.safeParse(stepped.computerUse ?? {}).success).toBeTrue();
  }
});

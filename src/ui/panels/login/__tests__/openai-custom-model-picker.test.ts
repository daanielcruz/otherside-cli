import { describe, expect, it, mock } from "bun:test";
import type { OpenAiCustomModelInfo } from "@/engine/providers/openai/models.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { listPanelPageSize } from "@/ui/chrome/string-view-panel.ts";
import type { OpenAiCustomActions } from "@/ui/panels/login/actions.ts";
import type { CustomModelPhase, Phase } from "@/ui/panels/login/flow.ts";
import { customModelListSpec, renderLoginFlow } from "@/ui/panels/login/flow-view.ts";
import { handleOpenAiCustomKey } from "@/ui/panels/login/openai-custom-flow.ts";
import { Glyph } from "@/ui/theme/theme.ts";

function makeModels(count: number): OpenAiCustomModelInfo[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `model-test-${String(index + 1).padStart(3, "0")}`,
    contextWindow: 128_000,
  }));
}

function makeModelPhase(
  count: number,
  overrides: Partial<CustomModelPhase> = {},
): CustomModelPhase {
  const models = makeModels(count);
  return {
    kind: "custom",
    step: "model",
    url: "http://127.0.0.1:4000",
    apiKey: "fixture-key",
    model: models[0]?.id ?? "",
    contextWindow: "128000",
    outputTokenLimit: "8192",
    models,
    cursor: 0,
    manual: false,
    failedDiscovery: false,
    message: `Found ${count} models.`,
    ...overrides,
  };
}

function key(
  name: string | undefined,
  sequence = "",
  mods: Partial<Pick<KeyEventData, "ctrl" | "meta" | "shift">> = {},
): KeyEventData {
  return {
    kind: "key",
    name,
    sequence,
    raw: sequence,
    ctrl: mods.ctrl ?? false,
    meta: mods.meta ?? false,
    shift: mods.shift ?? false,
    option: false,
    super: false,
    fn: false,
    isPasted: false,
  };
}

function stubActions(): OpenAiCustomActions {
  return {
    beginOpenAiCustomConfig: mock(() => {}),
    discoverOpenAiModels: mock(() => {}),
    startOpenAiTest: mock(() => {}),
    saveOpenAiCustomConfig: mock(() => {}),
  };
}

function driveKey(
  phase: Extract<Phase, { kind: "custom" }>,
  event: KeyEventData,
  opts: { pageSize?: number } = {},
) {
  let next: Phase = phase;
  let left = false;
  const applied: string[] = [];
  handleOpenAiCustomKey(phase, event, {
    actions: stubActions(),
    setPhase: (updated) => {
      next = updated;
    },
    leave: () => {
      left = true;
    },
    pageSize: opts.pageSize,
    applyText: (field) => {
      applied.push(field);
    },
  });
  return { next, left, applied };
}

describe("OpenAI Custom model picker", () => {
  it("fits 120 models inside an 18-row terminal with header and cursor visible at start, middle, and end", () => {
    for (const [cursor, expectedLabel] of [
      [0, "model-test-001"],
      [60, "model-test-061"],
      [119, "model-test-120"],
      [120, "Enter model manually"],
    ] as const) {
      const phase = makeModelPhase(120, { cursor });
      const lines = renderLoginFlow(phase, 80, 18).map(stripAnsi);
      const joined = lines.join("\n");

      expect(lines.length).toBeLessThanOrEqual(18);
      expect(joined).toContain("OpenAI Custom");
      expect(joined).toContain("Found 120 models.");
      expect(joined).toContain(expectedLabel);
      expect(
        lines.some((line) => line.includes(Glyph.chevron) && line.includes(expectedLabel)),
      ).toBe(true);
    }
  });

  it("shows overflow markers and dynamic label spacing on a 100x24 terminal", () => {
    const startLines = renderLoginFlow(makeModelPhase(120, { cursor: 0 }), 100, 24).map(stripAnsi);
    expect(startLines.length).toBeLessThanOrEqual(24);
    expect(startLines.some((line) => line.includes("↓") && line.includes("more"))).toBe(true);
    expect(startLines.some((line) => line.includes("model-test-001"))).toBe(true);

    const midLines = renderLoginFlow(makeModelPhase(120, { cursor: 60 }), 100, 24).map(stripAnsi);
    expect(midLines.length).toBeLessThanOrEqual(24);
    expect(midLines.some((line) => line.includes("↑") && line.includes("more"))).toBe(true);
    expect(midLines.some((line) => line.includes("↓") && line.includes("more"))).toBe(true);
    expect(midLines.some((line) => line.includes("model-test-061"))).toBe(true);
  });

  it("navigates with PgDn, PgUp, Home, End, j/k, and Ctrl+N/Ctrl+P", () => {
    let phase: CustomModelPhase = makeModelPhase(120);
    const pageSize = listPanelPageSize(customModelListSpec(phase, 100, 30), 100);
    expect(pageSize).toBeGreaterThan(1);

    phase = driveKey(phase, key("pagedown"), { pageSize }).next as CustomModelPhase;
    expect(phase.cursor).toBe(pageSize);

    phase = driveKey(phase, key("pageup"), { pageSize }).next as CustomModelPhase;
    expect(phase.cursor).toBe(0);

    phase = driveKey(phase, key("end"), { pageSize }).next as CustomModelPhase;
    expect(phase.cursor).toBe(120);

    phase = driveKey(phase, key("home"), { pageSize }).next as CustomModelPhase;
    expect(phase.cursor).toBe(0);

    phase = driveKey(phase, key("j", "j"), { pageSize }).next as CustomModelPhase;
    expect(phase.cursor).toBe(1);

    phase = driveKey(phase, key("k", "k"), { pageSize }).next as CustomModelPhase;
    expect(phase.cursor).toBe(0);

    phase = driveKey(phase, key("n", "\x0e", { ctrl: true }), { pageSize })
      .next as CustomModelPhase;
    expect(phase.cursor).toBe(1);

    phase = driveKey(phase, key("p", "\x10", { ctrl: true }), { pageSize })
      .next as CustomModelPhase;
    expect(phase.cursor).toBe(0);
  });

  it("filters with / search, keeps left arrow in search, and clears search on Esc before leaving", () => {
    let phase: CustomModelPhase = makeModelPhase(120);

    // `/` focuses search.
    phase = driveKey(phase, key("/", "/")).next as CustomModelPhase;
    expect(phase.searchFocused).toBe(true);

    // Typing filters models and updates cursor/model.
    for (const ch of "099") {
      phase = driveKey(phase, key(ch, ch)).next as CustomModelPhase;
    }
    expect(phase.searchQuery).toBe("099");
    expect(phase.model).toBe("model-test-099");

    // Left arrow moves the search caret without abandoning the flow.
    const leftStep = driveKey(phase, key("left"));
    expect(leftStep.left).toBe(false);
    phase = leftStep.next as CustomModelPhase;
    expect(phase.searchFocused).toBe(true);
    expect(phase.searchCursor).toBe(2);

    // Pressing `m` while search is focused types into search instead of switching to manual.
    const mInSearch = driveKey(phase, key("m", "m"));
    expect((mInSearch.next as CustomModelPhase).manual).toBe(false);

    // First Esc while focused with query clears the query and stays in search.
    const esc1 = driveKey(phase, key("escape"));
    expect(esc1.left).toBe(false);
    phase = esc1.next as CustomModelPhase;
    expect(phase.searchQuery).toBe("");
    expect(phase.searchFocused).toBe(true);

    // Second Esc exits search focus to the list without leaving the flow.
    const esc2 = driveKey(phase, key("escape"));
    expect(esc2.left).toBe(false);
    phase = esc2.next as CustomModelPhase;
    expect(phase.searchFocused).toBe(false);

    // Third Esc leaves the custom flow.
    const esc3 = driveKey(phase, key("escape"));
    expect(esc3.left).toBe(true);
  });

  it("clears an unfocused non-empty search query on Esc before leaving", () => {
    const phase = makeModelPhase(120, { searchQuery: "099", searchFocused: false });
    const esc1 = driveKey(phase, key("escape"));
    expect(esc1.left).toBe(false);
    expect((esc1.next as CustomModelPhase).searchQuery).toBe("");
  });

  it("keeps Enter model manually reachable via m, at list end, and when search matches 0 models", () => {
    const byShortcut = driveKey(makeModelPhase(120), key("m", "m")).next as CustomModelPhase;
    expect(byShortcut.manual).toBe(true);

    const noMatches = makeModelPhase(120, { searchQuery: "no-such-model", cursor: 0 });
    const rendered = renderLoginFlow(noMatches, 80, 18).map(stripAnsi).join("\n");
    expect(rendered).toContain("Enter model manually");

    const enterOnZero = driveKey(noMatches, key("return")).next as CustomModelPhase;
    expect(enterOnZero.manual).toBe(true);
  });

  it("does not abandon the custom flow on left arrow while editing text fields", () => {
    const credentials: Extract<Phase, { kind: "custom"; step: "credentials" }> = {
      kind: "custom",
      step: "credentials",
      field: 0,
      url: "http://127.0.0.1:4000",
      apiKey: "",
      model: "",
      contextWindow: "",
      outputTokenLimit: "",
      status: "input",
      message: "",
    };
    expect(driveKey(credentials, key("left")).left).toBe(false);

    const manual = makeModelPhase(5, { manual: true, model: "custom-model" });
    expect(driveKey(manual, key("left")).left).toBe(false);

    const context: Extract<Phase, { kind: "custom"; step: "context" }> = {
      kind: "custom",
      step: "context",
      url: "http://127.0.0.1:4000",
      apiKey: "",
      model: "custom-model",
      contextWindow: "128000",
      outputTokenLimit: "",
      status: "input",
      message: "Context",
    };
    expect(driveKey(context, key("left")).left).toBe(false);
  });

  it("windows login select phases within terminalRows", () => {
    const choices = Array.from({ length: 30 }, (_, index) => ({
      id: `choice-${index}`,
      label: `Option ${index + 1}`,
      fields: {},
    }));
    const phase: Extract<Phase, { kind: "select" }> = {
      kind: "select",
      provider: { id: "google-cloud", label: "Google Cloud", hint: "", signedIn: false },
      prompt: "Choose a project:",
      choices,
      cursor: 20,
    };
    const lines = renderLoginFlow(phase, 80, 18).map(stripAnsi);
    expect(lines.length).toBeLessThanOrEqual(18);
    expect(lines.some((line) => line.includes("Option 21"))).toBe(true);
  });
});

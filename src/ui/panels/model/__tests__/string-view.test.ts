import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
// Registers the provider config the picker lists models from.
import "@/engine/providers/codex/index.ts";
import { availableModelsForProvider, modelDisplayWithContext } from "@/engine/model/catalog.ts";
import { bedrockCatalog } from "@/engine/providers/aws-bedrock/catalog.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { googleCloudCatalog } from "@/engine/providers/google-cloud/catalog.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { readStringViewBrokerState } from "@/ui/chrome/status/string-view-state.ts";
import { createModelPanel } from "@/ui/panels/model/string-view.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";

const WIDTH = 90;
/** The picker reads the display provider off the broker state. */
const PROVIDER = "codex";

const ctx: StringViewContext = {
  requestRender: () => {},
  pushFocus: () => {},
  popFocus: () => {},
  terminalRows: () => 40,
};

const key = (name: string | undefined, overrides: Partial<KeyEventData> = {}): KeyEventData => ({
  kind: "key",
  fn: false,
  name,
  ctrl: false,
  meta: false,
  shift: false,
  option: false,
  super: false,
  sequence: undefined,
  raw: undefined,
  isPasted: false,
  ...overrides,
});

const letter = (char: string): KeyEventData => key(char, { sequence: char });

let previousConfigDir: string | undefined;
let configDir: string;
const initialEngine = appStore.getState().engine;

beforeEach(() => {
  previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  configDir = mkdtempSync(join(tmpdir(), "otherside-model-panel-"));
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  mkdirSync(configDir, { recursive: true });
  // Placeholder bundle: the picker only asks whether the provider has an entry.
  writeFileSync(
    join(configDir, "credentials.json"),
    JSON.stringify({ [PROVIDER]: { accessToken: "placeholder-not-a-real-token" } }),
    "utf8",
  );
  dispatch({
    type: "engine/setSlice",
    key: "broker",
    value: { ...readStringViewBrokerState(), provider: PROVIDER, model: firstModel() },
  });
});

afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
  removeScratch(configDir);
  dispatch({ type: "engine/setSlice", key: "broker", value: initialEngine.broker });
});

function sortedModels(): { id: string; label: string }[] {
  return availableModelsForProvider(PROVIDER)
    .map((model) => {
      const label = modelDisplayWithContext({ provider: PROVIDER, model: model.id });
      return { id: model.id, label, sortKey: label.split(" · ", 1)[0] ?? label };
    })
    .sort(
      (a, b) =>
        a.sortKey.localeCompare(b.sortKey, "en", { sensitivity: "base", numeric: true }) ||
        a.label.localeCompare(b.label, "en", { sensitivity: "base", numeric: true }) ||
        a.id.localeCompare(b.id, "en", { sensitivity: "base", numeric: true }),
    );
}

function firstModel(): string {
  return sortedModels()[0]?.id ?? "";
}

function secondModel(): string {
  return sortedModels()[1]?.id ?? "";
}

async function mountedPanel(onClose: () => void = () => {}): Promise<StringViewPanel> {
  const panel = createModelPanel(onClose);
  await new Promise<void>((resolve) => {
    panel.mount?.({
      ...ctx,
      requestRender: () => {
        if (panel.render(WIDTH).map(stripAnsi).join("\n").includes("Log out")) resolve();
      },
    });
  });
  return panel;
}

function persistedConfig(): Record<string, unknown> {
  const path = join(configDir, "settings.json");
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

describe("verified model lists", () => {
  beforeEach(() => {
    registerAllProviders();
    writeFileSync(
      join(configDir, "credentials.json"),
      JSON.stringify({
        "aws-bedrock": { apiKey: "fixture-key", region: "us-east-1" },
        "google-cloud": { project: "sample-project", account: "fixture@example.org" },
      }),
    );
  });

  afterEach(() => {
    bedrockCatalog.clear();
    googleCloudCatalog.clear();
  });

  function display(provider: "aws-bedrock" | "google-cloud") {
    dispatch({
      type: "engine/setSlice",
      key: "broker",
      value: {
        ...readStringViewBrokerState(),
        provider,
        model: "not-in-the-catalog",
      },
    });
  }

  it("keeps fallback and active models out of loading and failed lists, then retries in place", async () => {
    display("aws-bedrock");
    const response = Promise.withResolvers<Response>();
    const fetch = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockReturnValueOnce(response.promise)
      .mockResolvedValueOnce(new Response("ok"));
    const failed = Promise.withResolvers<void>();
    const loaded = Promise.withResolvers<void>();
    const panel = createModelPanel(() => {});
    const render = () => panel.render(WIDTH).map(stripAnsi).join("\n");
    try {
      panel.mount?.({
        ...ctx,
        requestRender() {
          const view = render();
          if (view.includes("Retry loading models")) failed.resolve();
          if (view.includes("Opus 4.6") && !view.includes("Loading")) loaded.resolve();
        },
      });
      await failed.promise;
      expect(render()).not.toMatch(/GLM|Opus|not-in-the-catalog/);
      panel.handleKey(key("return"));
      expect(render()).toContain("Loading available models");
      expect(render()).not.toMatch(/GLM|Opus|not-in-the-catalog/);
      response.resolve(
        Response.json({
          inferenceProfileSummaries: [
            {
              inferenceProfileId: "global.anthropic.claude-opus-4-6-v1",
              inferenceProfileName: "Global Opus 4.6",
            },
          ],
        }),
      );
      await loaded.promise;
      expect(render()).not.toMatch(/GLM|Opus 5.5|not-in-the-catalog|Retry/);
      expect(fetch).toHaveBeenCalledTimes(3);
      bedrockCatalog.clear();
      expect(render()).toContain("Opus 4.6");
      writeFileSync(
        join(configDir, "credentials.json"),
        JSON.stringify({
          "aws-bedrock": { apiKey: "different-fixture-key", region: "us-east-1" },
        }),
      );
      expect(render()).not.toContain("Opus 4.6");
    } finally {
      panel.unmount?.();
      fetch.mockRestore();
    }
  });

  it("only shows cached Google Cloud models verified for this project when offline", async () => {
    display("google-cloud");
    const refresh = spyOn(googleCloudCatalog, "refresh").mockResolvedValue(false);
    writeFileSync(
      join(configDir, "google-cloud-models.json"),
      JSON.stringify({
        version: 1,
        key: "sample-project:fixture@example.org",
        routes: [
          {
            id: "gemini-3.5-flash",
            displayName: "Google Gemini 3.5 Flash",
            protocol: "google",
            publisher: "google",
            efforts: ["low"],
            defaultEffort: "low",
            contextWindow: 1048576,
            autoCompactTokenLimit: 1015576,
          },
        ],
      }),
    );
    try {
      const panel = await mountedPanel();
      const render = () => panel.render(WIDTH).map(stripAnsi).join("\n");
      expect(render()).toContain("Gemini 3.5 Flash");
      expect(render()).toContain("Retry loading models");
      expect(render()).not.toMatch(/Muse|Opus|not-in-the-catalog/);
      writeFileSync(
        join(configDir, "credentials.json"),
        JSON.stringify({
          "google-cloud": { project: "other-project", account: "fixture@example.org" },
        }),
      );
      expect(render()).not.toMatch(/Gemini|Muse|Opus|not-in-the-catalog/);
      panel.unmount?.();
    } finally {
      refresh.mockRestore();
    }
  });
});

describe("model picker session-only selection", () => {
  it("routes the session to the highlighted model without writing the default", async () => {
    let closed = false;
    const panel = await mountedPanel(() => {
      closed = true;
    });

    panel.handleKey(key("down"));
    panel.handleKey(letter("s"));

    expect(closed).toBe(true);
    expect(readStringViewBrokerState().model).toBe(secondModel());
    expect(persistedConfig().defaultModel).toBeUndefined();
    panel.unmount?.();
  });

  it("still writes the default when the model is taken with Enter", async () => {
    const panel = await mountedPanel();

    panel.handleKey(key("down"));
    panel.handleKey(key("return"));

    expect(readStringViewBrokerState().model).toBe(secondModel());
    expect(persistedConfig().defaultModel).toBe(secondModel());
    panel.unmount?.();
  });

  it("offers the session pick in the footer", async () => {
    const panel = await mountedPanel();
    expect(panel.render(WIDTH).map(stripAnsi).join("\n")).toContain("s this session only");
    panel.unmount?.();
  });

  it("ignores `s` on a row that is not a model", async () => {
    const panel = await mountedPanel();
    panel.handleKey(key("end"));
    const before = readStringViewBrokerState().model;

    panel.handleKey(letter("s"));

    expect(readStringViewBrokerState().model).toBe(before);
    panel.unmount?.();
  });
});

describe("model picker list keys", () => {
  it("takes the nth model on its digit without writing the default away", async () => {
    let closed = false;
    const panel = await mountedPanel(() => {
      closed = true;
    });

    panel.handleKey(key("number", { sequence: "2" }));

    expect(closed).toBe(true);
    expect(readStringViewBrokerState().model).toBe(secondModel());
    expect(persistedConfig().defaultModel).toBe(secondModel());
    panel.unmount?.();
  });

  it("steps with j/k the way it steps with the arrows", async () => {
    const panel = await mountedPanel();
    panel.handleKey(letter("j"));
    panel.handleKey(letter("s"));
    expect(readStringViewBrokerState().model).toBe(secondModel());
    panel.unmount?.();
  });
});

describe("model picker sign-out row", () => {
  function storedProvider(): unknown {
    const bundle = JSON.parse(readFileSync(join(configDir, "credentials.json"), "utf8")) as Record<
      string,
      unknown
    >;
    return bundle[PROVIDER];
  }

  it("asks for a second Enter before it signs out", async () => {
    const panel = await mountedPanel();
    panel.handleKey(key("end"));

    panel.handleKey(key("return"));

    expect(panel.render(WIDTH).map(stripAnsi).join("\n")).toContain(
      "Press Enter again to sign out",
    );
    expect(storedProvider()).toBeDefined();
    panel.unmount?.();
  });

  it("forgets the first Enter once the cursor leaves the row", async () => {
    const panel = await mountedPanel();
    panel.handleKey(key("end"));
    panel.handleKey(key("return"));

    panel.handleKey(key("up"));
    panel.handleKey(key("end"));
    panel.handleKey(key("return"));

    expect(storedProvider()).toBeDefined();
    panel.unmount?.();
  });
});

describe("model picker alphabetical ordering", () => {
  beforeEach(() => {
    registerAllProviders();
  });

  function renderedRows(panel: StringViewPanel): string[] {
    return panel
      .render(WIDTH)
      .map(stripAnsi)
      .map((line) =>
        line
          .replace(/[│╭╮╰╯─]/g, "")
          .replace(/\s+/g, " ")
          .trim(),
      )
      .filter((line) => line.length > 0);
  }

  it("lists models alphabetically by displayed name", async () => {
    const panel = await mountedPanel();
    const modelLines = renderedRows(panel)
      .map((line) => line.replace(/^❯ /, ""))
      .filter((line) => line.includes(" · ") && line.includes("context"));

    expect(modelLines.map((line) => line.split(" · ", 1)[0])).toEqual(
      sortedModels().map((model) => model.label.split(" · ", 1)[0]),
    );
    expect(modelLines[0]).toStartWith("GPT-6 Astra");
    expect(modelLines[1]).toStartWith("GPT-6 Luna");
    panel.unmount?.();
  });

  it("lists signed-in providers first alphabetically, then signed-out providers alphabetically", async () => {
    writeFileSync(
      join(configDir, "credentials.json"),
      JSON.stringify({
        zai: { apiKey: "placeholder-zai" },
        codex: { accessToken: "placeholder-codex" },
        xai: { apiKey: "placeholder-xai" },
      }),
      "utf8",
    );
    const panel = await mountedPanel();
    panel.handleKey(key("end"));
    panel.handleKey(key("up"));
    panel.handleKey(key("return"));

    const rows = renderedRows(panel);
    const providerLines = rows
      .map((line) => line.replace(/^❯ /, ""))
      .filter((line) => !line.startsWith("/model") && !line.startsWith("Choose a provider"))
      .filter((line) => !line.includes("navigate") && !line.includes("select"));

    const signedIn = providerLines.filter((line) => line.includes("✓"));
    const signedOut = providerLines.filter((line) => !line.includes("✓"));

    expect(signedIn.map((line) => line.split(" · ", 1)[0])).toEqual(["Codex", "xAI", "Z.AI"]);
    expect(providerLines.slice(0, signedIn.length)).toEqual(signedIn);
    expect(signedOut).toEqual([
      "Anthropic",
      "Antigravity",
      "AWS Bedrock",
      "DeepSeek",
      "Google Cloud",
      "Kimi",
      "MiniMax",
      "OpenAI Custom",
      "OpenCode Go",
    ]);

    // Selecting the 2nd signed-in provider (xAI) opens xAI's models in alphabetical order.
    panel.handleKey(key("down"));
    panel.handleKey(key("return"));
    const xaiView = panel.render(WIDTH).map(stripAnsi).join("\n");
    expect(xaiView).toContain("xAI");
    const grok46 = xaiView.indexOf("Grok 4.6");
    const grok47 = xaiView.indexOf("Grok 4.7");
    expect(grok46).toBeGreaterThan(-1);
    expect(grok47).toBeGreaterThan(grok46);
    panel.unmount?.();
  });
});

describe("model picker search box", () => {
  beforeEach(() => {
    registerAllProviders();
    writeFileSync(
      join(configDir, "credentials.json"),
      JSON.stringify({ "opencode-go": { apiKey: "placeholder-opencode-go" } }),
      "utf8",
    );
    dispatch({
      type: "engine/setSlice",
      key: "broker",
      value: {
        ...readStringViewBrokerState(),
        provider: "opencode-go",
        model: availableModelsForProvider("opencode-go")[0]?.id ?? "",
      },
    });
  });

  function typeText(panel: StringViewPanel, text: string): void {
    for (const ch of text) panel.handleKey(letter(ch));
  }

  function strippedLines(panel: StringViewPanel): string[] {
    return panel.render(WIDTH).map(stripAnsi);
  }

  it("focuses search on open, places the model total after the search bar, and filters live on typing", async () => {
    const total = availableModelsForProvider("opencode-go").length;
    expect(total).toBeGreaterThanOrEqual(10);

    let closed = false;
    const panel = await mountedPanel(() => {
      closed = true;
    });
    const initial = strippedLines(panel);
    const searchBottomIdx = initial.findIndex((line) => line.includes("╰"));
    const countIdx = initial.findIndex((line) => line.includes(`${total} models`));
    expect(searchBottomIdx).toBeGreaterThan(-1);
    expect(countIdx).toBeGreaterThan(searchBottomIdx);

    // Typing shortcut letters like k/s/digits filters instead of navigating or selecting.
    typeText(panel, "kimi");
    expect(closed).toBe(false);
    const filtered = strippedLines(panel);
    const filteredBottomIdx = filtered.findIndex((line) => line.includes("╰"));
    const filteredCountIdx = filtered.findIndex((line) => line.includes(`2 of ${total} models`));
    expect(filteredCountIdx).toBeGreaterThan(filteredBottomIdx);
    expect(filtered.join("\n")).toContain("Kimi K3");
    expect(filtered.join("\n")).not.toContain("GLM-5.4");

    // Down exits search to the first filtered model; Enter selects it.
    panel.handleKey(key("down"));
    panel.handleKey(key("return"));
    expect(closed).toBe(true);
    expect(readStringViewBrokerState().provider).toBe("opencode-go");
    expect(readStringViewBrokerState().model).toContain("kimi");
    panel.unmount?.();
  });

  it("climbs back into search on Up from row 0 and on slash, and clears/exits on Esc and Ctrl+C", async () => {
    const total = availableModelsForProvider("opencode-go").length;
    let closed = false;
    const panel = await mountedPanel(() => {
      closed = true;
    });

    // Leave search to row 0, climb back on Up, then leave and jump back on /.
    panel.handleKey(key("down"));
    expect(strippedLines(panel).join("\n")).toContain("/ search");
    panel.handleKey(key("up"));
    expect(strippedLines(panel).join("\n")).toContain("type filter");

    panel.handleKey(key("return"));
    panel.handleKey(key("down"));
    panel.handleKey(letter("/"));
    expect(strippedLines(panel).join("\n")).toContain("type filter");

    // Non-matching query shows 0 of N and no-match message after the search box.
    typeText(panel, "zzzz");
    const emptyText = strippedLines(panel).join("\n");
    expect(emptyText).toContain(`0 of ${total} models`);
    expect(emptyText).toContain('No models match "zzzz"');

    // Esc clears query first, second Esc leaves search, third Esc closes.
    panel.handleKey(key("escape"));
    expect(closed).toBe(false);
    expect(strippedLines(panel).join("\n")).toContain(`${total} models`);
    expect(strippedLines(panel).join("\n")).toContain("type filter");

    panel.handleKey(key("escape"));
    expect(closed).toBe(false);
    expect(strippedLines(panel).join("\n")).toContain("/ search");

    panel.handleKey(key("escape"));
    expect(closed).toBe(true);
    panel.unmount?.();
  });

  it("clears a non-empty query on Ctrl+C first and closes on the next Ctrl+C", async () => {
    let closed = false;
    const panel = await mountedPanel(() => {
      closed = true;
    });
    const ctrlC = key("c", { ctrl: true, sequence: "\x03" });

    typeText(panel, "glm");
    panel.handleKey(ctrlC);
    expect(closed).toBe(false);
    expect(strippedLines(panel).join("\n")).not.toContain("of ");

    panel.handleKey(ctrlC);
    expect(closed).toBe(true);
    panel.unmount?.();
  });
});

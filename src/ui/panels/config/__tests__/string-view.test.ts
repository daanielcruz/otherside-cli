import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import { bootstrapLlmApiRegistry, registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { Agent } from "@/engine/queue/index.ts";
import { scriptedProvider, turnHost } from "@/engine/queue/runtime/__tests__/turn-fixture.ts";
import * as gitStatus from "@/engine/queue/runtime/git-status.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { clearAssembledTurn, getAssembledTurn } from "@/engine/translator/assembled.ts";
import * as deviceListingModule from "@/engine/voice/conversation/device-listing.ts";
import { loadConfigSync } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import * as credentials from "@/kernel/storage/credentials.ts";
import { startAgentConfigSubscriber } from "@/store/subscribers/agent-config.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";
import { createConfigPanel } from "../string-view.ts";

const WIDTH = 80;
/** More key presses than any page has rows, so a run of them ends at the list's edge. */
const PAST_EVERY_ROW = 16;
/** SGR 7 — the reverse-video introducer of the active-but-unfocused chip. */
const REVERSE_VIDEO = "\x1b[7m";
/** The SGR opener a style renders with, without re-deriving frame geometry. */
const sgrOpenFor = (styles: Parameters<typeof renderTextWithStyles>[1]): string => {
  const rendered = renderTextWithStyles("x", styles);
  return rendered.slice(0, rendered.indexOf("x"));
};

const HEADER_HINTS = "←/→/tab to switch · ↓ to return · Esc to close";
const SEARCH_HINTS = "Type to filter · Enter/↓ to select · ↑ to tabs · Esc to clear";
const LIST_HINTS = "Enter/Space to change · / to search · Esc to close";
const READONLY_HINTS = "/ to search · Esc to close";
const DETAILS_HINTS = "←/→/tab to switch · Esc to close";

const originalColorLevel = chalk.level;
/** The panels these tests open never ask this machine's audio system for its devices. */
const deviceListing = spyOn(deviceListingModule, "listConversationDevices");
/** A listing another file's panel completed must not show as a recent one here. */
const recentDevices = spyOn(deviceListingModule, "recentConversationDevices");

beforeAll(() => {
  registerAllProviders();
  bootstrapLlmApiRegistry();
  chalk.level = 3;
  deviceListing.mockResolvedValue(null);
  recentDevices.mockReturnValue(null);
});

afterAll(() => {
  chalk.level = originalColorLevel;
  deviceListing.mockRestore();
  recentDevices.mockRestore();
});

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

const press = (panel: StringViewPanel, ...keys: KeyEventData[]): void => {
  for (const event of keys) panel.handleKey(event);
};

/** The active chip in each focus state of the shared chrome contract. */
const chip = (label: string, focus: "header" | "content"): string =>
  focus === "header"
    ? renderTextWithStyles(` ${label} `, {
        bold: true,
        backgroundColor: Color.panelAccent,
        color: Color.tabSelectedText,
      })
    : renderTextWithStyles(` ${label} `, { bold: true, inverse: true });

const tabRowOf = (panel: StringViewPanel): string => {
  const row = panel.render(WIDTH).find((line) => stripAnsi(line).includes(" Details "));
  expect(row).toBeDefined();
  return row!;
};

const hintLineOf = (panel: StringViewPanel): string => {
  const lines = panel.render(WIDTH);
  return stripAnsi(lines.at(-2)!).trim();
};

const searchBoxShows = (panel: StringViewPanel, text: string): boolean =>
  panel.render(WIDTH).some((line) => stripAnsi(line).includes(`${Glyph.search} ${text}`));

describe("config panel settings of the open session", () => {
  it("applies each choice to the next request of the same session before any file watch", async () => {
    const root = mkdtempSync(join(tmpdir(), "panel-workflow-"));
    const priorConfig = process.env.OTHERSIDE_CONFIG_DIR;
    const priorPolicy = process.env.OTHERSIDE_POLICY_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    process.env.OTHERSIDE_POLICY_DIR = join(root, "policy");
    registerAllBuiltins();
    const sessionId = "panel-workflow-test";
    const { deps } = turnHost(sessionId, { cwd: root });
    deps.config.memoryRecall = false;
    const agent = new Agent(deps);
    const dispose = startAgentConfigSubscriber(agent);
    const git = spyOn(gitStatus, "sessionGitStatus").mockResolvedValue(null);
    const { provider } = scriptedProvider(Array(5).fill("done"));
    providers.register(provider);
    const directory = spyOn(process, "cwd").mockReturnValue(root);
    const outputStyle = () =>
      /# Output Style: (\w+)/.exec(JSON.stringify(getAssembledTurn(sessionId)?.harness))?.[1];
    const toggle = (query: string, ...picking: KeyEventData[]) => {
      const panel = createConfigPanel(() => {}, { initialTab: "behaviour" });
      press(
        panel,
        ...[...query].map((name) => key(name, { sequence: name })),
        key("return"),
        key("return"),
        ...picking,
        key("escape"),
      );
    };
    const declaresWorkflow = async (text: string) => {
      await Array.fromAsync(agent.runTurn(text));
      return getAssembledTurn(sessionId)?.tools.some((tool) => tool.name === "Workflow");
    };
    try {
      expect(await declaresWorkflow("ordinary task")).toBe(false);
      toggle("workflows");
      expect(await declaresWorkflow("next task")).toBe(true);
      expect(loadConfigSync().enableWorkflows).toBe(true);
      toggle("workflows");
      expect(await declaresWorkflow("another task")).toBe(false);
      expect(loadConfigSync().enableWorkflows).toBe(false);
      expect(outputStyle()).toBe("default");
      toggle("output style", key("down"), key("return"));
      await declaresWorkflow("styled task");
      expect(outputStyle()).toBe("Proactive");
      expect(agent.deps.config.memoryRecall).toBe(false);
    } finally {
      dispose();
      agent.dispose();
      clearAssembledTurn(sessionId);
      git.mockRestore();
      directory.mockRestore();
      registerAllProviders();
      if (priorConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = priorConfig;
      if (priorPolicy === undefined) delete process.env.OTHERSIDE_POLICY_DIR;
      else process.env.OTHERSIDE_POLICY_DIR = priorPolicy;
      removeScratch(root);
    }
  });
});

describe("config panel focus model", () => {
  it("opens with search focused and the active chip in reverse-video", () => {
    const panel = createConfigPanel(() => {});
    const tabRow = tabRowOf(panel);
    expect(tabRow).toContain(chip("Models", "content"));
    expect(tabRow).toContain(REVERSE_VIDEO);
    expect(tabRow).not.toContain(chip("Models", "header"));
    expect(panel.render(WIDTH).join("\n")).toContain(
      "  " + sgrOpenFor({ color: Color.panelAccent }) + Glyph.boxTopLeft,
    );
    expect(hintLineOf(panel)).toBe(SEARCH_HINTS);
  });

  it("opens the details tab with the header focused when search is absent", () => {
    const panel = createConfigPanel(() => {}, { initialTab: "details" });
    expect(tabRowOf(panel)).toContain(chip("Details", "header"));
    expect(hintLineOf(panel)).toBe(DETAILS_HINTS);
  });

  it("moves focus between search and header on up/down and recolors the chip", () => {
    const panel = createConfigPanel(() => {});
    press(panel, key("up"));
    const headerRow = tabRowOf(panel);
    expect(headerRow).toContain(chip("Models", "header"));
    expect(headerRow).not.toContain(REVERSE_VIDEO);
    expect(hintLineOf(panel)).toBe(HEADER_HINTS);

    press(panel, key("down"));
    expect(tabRowOf(panel)).toContain(chip("Models", "content"));
    expect(hintLineOf(panel)).toBe(SEARCH_HINTS);
  });

  it("cycles tabs on tab/left/right only while the header holds focus", () => {
    const panel = createConfigPanel(() => {});
    press(panel, key("tab", { sequence: "\t" }));
    expect(tabRowOf(panel)).toContain(chip("Models", "content"));
    expect(hintLineOf(panel)).toBe(SEARCH_HINTS);

    press(panel, key("up"), key("tab", { sequence: "\t" }));
    expect(tabRowOf(panel)).toContain(chip("Behaviour", "header"));

    press(panel, key("right"));
    expect(tabRowOf(panel)).toContain(chip("Voice", "header"));
    press(panel, key("right"));
    expect(tabRowOf(panel)).toContain(chip("Terminal", "header"));
    press(panel, key("right"));
    expect(tabRowOf(panel)).toContain(chip("Details", "header"));
    expect(hintLineOf(panel)).toBe(DETAILS_HINTS);
    press(panel, key("left"));
    expect(tabRowOf(panel)).toContain(chip("Terminal", "header"));
  });
});

describe("config panel search machine", () => {
  it("hands focus to the list on enter and shows the row-action hints", () => {
    const panel = createConfigPanel(() => {});
    press(panel, key("return"));
    expect(hintLineOf(panel)).toBe(READONLY_HINTS);
  });

  it("re-enters on slash, types into the query, and walks the Esc ladder to close", () => {
    let closed = false;
    const panel = createConfigPanel(() => {
      closed = true;
    });
    press(panel, key("return"));
    expect(hintLineOf(panel)).toBe(READONLY_HINTS);

    press(panel, key("/", { sequence: "/" }));
    expect(hintLineOf(panel)).toBe(SEARCH_HINTS);
    press(panel, key("l", { sequence: "l" }), key("a", { sequence: "a" }));
    expect(searchBoxShows(panel, "la")).toBe(true);

    press(panel, key("escape"));
    expect(searchBoxShows(panel, "la")).toBe(false);
    expect(hintLineOf(panel)).toBe(SEARCH_HINTS);

    press(panel, key("escape"));
    expect(hintLineOf(panel)).toBe(READONLY_HINTS);
    expect(closed).toBe(false);

    press(panel, key("escape"));
    expect(closed).toBe(true);
  });

  it("closes from the header on escape", () => {
    let closed = false;
    const panel = createConfigPanel(() => {
      closed = true;
    });
    press(panel, key("up"), key("escape"));
    expect(closed).toBe(true);
  });
});

describe("config panel jumps and half-page scrolling", () => {
  const tallPanel = (): StringViewPanel => {
    const panel = createConfigPanel(() => {});
    panel.mount?.({
      requestRender: () => {},
      pushFocus: () => {},
      popFocus: () => {},
      terminalRows: () => 40,
    });
    return panel;
  };

  /** The row the cursor sits on: the list row that carries the chevron. */
  const selectedRowOf = (panel: StringViewPanel, width = WIDTH): string => {
    const line = panel
      .render(width)
      .map(stripAnsi)
      .find((row) => row.startsWith(`  ${Glyph.chevron}`));
    return (line ?? "").trim();
  };

  it("frames each accent heading with one blank line, including search and section margins", () => {
    const panel = tallPanel();
    press(panel, key("up"), key("right"), key("down"));
    for (const width of [100, 42]) {
      const frame = panel.render(width);
      const lines = frame.map((line) => stripAnsi(line).trim());
      for (const [heading, first] of [
        ["Permissions", "Default permission mode"],
        ["Conversation", "Effort"],
      ] as const) {
        const title = lines.indexOf(heading);
        expect(title).toBeGreaterThan(1);
        expect(frame[title]).toContain(renderTextWithStyles(heading, { color: Color.panelAccent }));
        expect(lines[title - 2]).not.toBe("");
        expect(lines[title - 1]).toBe("");
        expect(lines[title + 1]).toBe("");
        expect(lines[title + 2]).toStartWith(first);
      }
    }
  });

  it("uses the existing separator above Providers", () => {
    const panel = tallPanel();
    press(panel, key("up"), key("left"));
    const frame = panel.render(WIDTH);
    const lines = frame.map((line) => stripAnsi(line).trim());
    const title = lines.indexOf("Providers");
    expect(title).toBeGreaterThan(1);
    expect(frame[title]).toContain(renderTextWithStyles("Providers", { color: Color.panelAccent }));
    expect(lines[title - 2]).not.toBe("");
    expect(lines[title - 1]).toBe("");
    expect(lines[title + 1]).toBe("");
    expect(lines[title + 2]).not.toBe("");
  });

  it("keeps the cursor on settings across sections, narrow scrolling and search", () => {
    const panel = createConfigPanel(() => {}, { initialTab: "behaviour" });
    press(panel, key("return"));
    expect(selectedRowOf(panel)).toContain("Default permission mode");
    expect(hintLineOf(panel)).toBe(LIST_HINTS);
    const narrowHeight = panel.render(42).length;
    press(panel, key("down"));
    expect(selectedRowOf(panel, 42)).toContain("Effort");
    expect(panel.render(42)).toHaveLength(narrowHeight);
    press(panel, key("down"));
    expect(selectedRowOf(panel, 42)).toContain("Auto-compact");
    press(panel, key("up"), key("up"));
    expect(selectedRowOf(panel, 42)).toContain("Default permission mode");
    press(
      panel,
      key("/", { sequence: "/" }),
      ...[..."effort"].map((name) => key(name, { sequence: name })),
      key("return"),
    );
    expect(selectedRowOf(panel, 42)).toContain("Effort");
  });

  it("reaches the tabs by letter from the list, and comes back the same way", () => {
    const panel = tallPanel();
    press(panel, key("return"));
    expect(hintLineOf(panel)).toBe(READONLY_HINTS);

    press(panel, key("d", { sequence: "d" }));
    expect(tabRowOf(panel)).toContain(chip("Details", "header"));
    expect(hintLineOf(panel)).toBe(DETAILS_HINTS);

    press(panel, key("b", { sequence: "b" }));
    expect(tabRowOf(panel)).toContain(chip("Behaviour", "content"));
    press(panel, key("return"), key("m", { sequence: "m" }));
    expect(tabRowOf(panel)).toContain(chip("Models", "content"));
    expect(hintLineOf(panel)).toBe(SEARCH_HINTS);
  });

  it("keeps the letters in the query while the search box holds focus", () => {
    const panel = tallPanel();
    press(panel, key("d", { sequence: "d" }));
    expect(searchBoxShows(panel, "d")).toBe(true);
    expect(tabRowOf(panel)).toContain(chip("Models", "content"));
  });

  it("moves the row cursor by half a page on ctrl+d and back on ctrl+u", () => {
    const stepper = tallPanel();
    press(stepper, key("return"));
    const first = selectedRowOf(stepper);
    press(stepper, key("down"));
    const oneDown = selectedRowOf(stepper);

    const pager = tallPanel();
    press(pager, key("return"));
    expect(selectedRowOf(pager)).toBe(first);

    press(pager, key("d", { ctrl: true }));
    const halfDown = selectedRowOf(pager);
    expect(halfDown).not.toBe(first);
    expect(halfDown).not.toBe(oneDown);

    press(pager, key("u", { ctrl: true }));
    expect(selectedRowOf(pager)).toBe(first);
  });

  it("leaves the half-page keys alone while the search box holds focus", () => {
    const panel = tallPanel();
    press(panel, key("d", { ctrl: true }));
    expect(hintLineOf(panel)).toBe(SEARCH_HINTS);
    expect(searchBoxShows(panel, "d")).toBe(false);
  });
});

describe("config panel audio devices", () => {
  const FIXTURE_DEVICES = {
    inputs: [{ id: "fixture:mic", name: "Fixture microphone", isDefault: true }],
    outputs: [],
  };
  type Listing = Promise<typeof FIXTURE_DEVICES | null>;
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  const microphoneRow = (panel: StringViewPanel): string =>
    stripAnsi(panel.render(WIDTH).find((line) => stripAnsi(line).includes("Microphone")) ?? "");
  const pendingListing = () => {
    let resolve: (devices: typeof FIXTURE_DEVICES | null) => void = () => {};
    const promise: Listing = new Promise((resolver) => {
      resolve = resolver;
    });
    return { promise, resolve };
  };
  const credentialLoad = spyOn(credentials, "loadAll");
  const renders = { count: 0 };

  beforeAll(() => {
    credentialLoad.mockResolvedValue({});
  });

  afterAll(() => {
    credentialLoad.mockRestore();
  });

  /** Mounts the panel on the voice page; the first render starts its listing. */
  const openVoicePage = async (): Promise<StringViewPanel> => {
    const panel = createConfigPanel(() => {}, { initialTab: "voice" });
    renders.count = 0;
    panel.mount?.({
      requestRender: () => {
        renders.count++;
      },
      pushFocus: () => {},
      popFocus: () => {},
      terminalRows: () => 60,
    });
    return panel;
  };

  /** From the search box into the list, then to the behaviour page and back by the pages' jump keys. */
  const leavePage = (panel: StringViewPanel): void => {
    press(panel, key("return"), key("b", { sequence: "b" }));
  };
  const returnToPage = (panel: StringViewPanel): void => {
    press(panel, key("return"), key("v", { sequence: "v" }));
  };

  it("never lists the devices on a redraw: once per opening of their page", async () => {
    // Listings other panels of this file started run first, so the count is this panel's.
    await settle();
    const listing = deviceListing.mockClear().mockResolvedValue(FIXTURE_DEVICES);
    try {
      const panel = await openVoicePage();
      expect(microphoneRow(panel)).toContain("Listing devices…");
      press(panel, key("return"));
      for (let step = 0; step < PAST_EVERY_ROW; step++) {
        press(panel, key("down"));
        panel.render(WIDTH);
      }
      expect(listing).toHaveBeenCalledTimes(1);

      await settle();
      expect(microphoneRow(panel)).toContain("System default");
      for (let step = 0; step < PAST_EVERY_ROW; step++) {
        press(panel, key("up"));
        panel.render(WIDTH);
      }
      await settle();
      expect(listing).toHaveBeenCalledTimes(1);

      press(panel, key("b", { sequence: "b" }), key("return"), key("down"));
      panel.render(WIDTH);
      await settle();
      expect(listing).toHaveBeenCalledTimes(1);
      returnToPage(panel);
      expect(microphoneRow(panel)).toContain("Listing devices…");
      expect(listing).toHaveBeenCalledTimes(2);
    } finally {
      deviceListing.mockResolvedValue(null);
    }
  });

  it("keeps handling keys and showing the listing rows until the devices are found", async () => {
    const pending = pendingListing();
    deviceListing.mockClear().mockReturnValue(pending.promise);
    try {
      const panel = await openVoicePage();
      expect(microphoneRow(panel)).toContain("Listing devices…");

      leavePage(panel);
      expect(microphoneRow(panel)).toBe("");
      returnToPage(panel);
      expect(microphoneRow(panel)).toContain("Listing devices…");

      pending.resolve(FIXTURE_DEVICES);
      await settle();
      expect(microphoneRow(panel)).toContain("System default");
    } finally {
      deviceListing.mockResolvedValue(null);
    }
  });

  it("drops a result that arrives while the user is on another page", async () => {
    const pending = pendingListing();
    deviceListing.mockClear().mockReturnValue(pending.promise);
    try {
      const panel = await openVoicePage();
      panel.render(WIDTH);
      leavePage(panel);
      panel.render(WIDTH);
      await settle();
      renders.count = 0;

      pending.resolve(FIXTURE_DEVICES);
      await settle();
      expect(renders.count).toBe(0);
    } finally {
      deviceListing.mockResolvedValue(null);
    }
  });

  it("drops a result that arrives after the panel closed", async () => {
    const pending = pendingListing();
    deviceListing.mockClear().mockReturnValue(pending.promise);
    try {
      const panel = await openVoicePage();
      panel.render(WIDTH);
      await settle();
      panel.unmount?.();
      renders.count = 0;

      pending.resolve(FIXTURE_DEVICES);
      await settle();
      expect(renders.count).toBe(0);
    } finally {
      deviceListing.mockResolvedValue(null);
    }
  });

  it("keeps a result from an earlier opening of the page out of the current one", async () => {
    const earlier = pendingListing();
    const current = pendingListing();
    deviceListing
      .mockClear()
      .mockReturnValueOnce(earlier.promise)
      .mockReturnValueOnce(current.promise);
    try {
      const panel = await openVoicePage();
      panel.render(WIDTH);
      leavePage(panel);
      returnToPage(panel);
      panel.render(WIDTH);

      earlier.resolve({
        inputs: [{ id: "fixture:old", name: "Earlier microphone", isDefault: true }],
        outputs: [],
      });
      await settle();
      expect(microphoneRow(panel)).toContain("Listing devices…");

      current.resolve(FIXTURE_DEVICES);
      await settle();
      expect(microphoneRow(panel)).toContain("System default");
    } finally {
      deviceListing.mockResolvedValue(null);
    }
  });

  it("shows a recent list at once while the page's own listing runs", async () => {
    const pending = pendingListing();
    deviceListing.mockClear().mockReturnValue(pending.promise);
    recentDevices.mockReturnValue(FIXTURE_DEVICES);
    try {
      const panel = await openVoicePage();
      expect(microphoneRow(panel)).toContain("System default");
      expect(deviceListing).toHaveBeenCalledTimes(1);

      leavePage(panel);
      recentDevices.mockReturnValue(null);
      returnToPage(panel);
      expect(microphoneRow(panel)).toContain("Listing devices…");
    } finally {
      recentDevices.mockReturnValue(null);
      deviceListing.mockResolvedValue(null);
    }
  });

  it("shows what a missing audio component shows when the listing finds no devices", async () => {
    deviceListing.mockClear().mockResolvedValue(null);
    const panel = await openVoicePage();
    expect(microphoneRow(panel)).toContain("Listing devices…");
    await settle();
    expect(microphoneRow(panel)).toContain("System default");
  });
});

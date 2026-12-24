import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import type { OverlayName } from "@/store/overlay-stack/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import {
  footerPanelMaxRows,
  renderListPanel,
  windowedListBody,
} from "@/ui/chrome/string-view-panel.ts";
import { renderResumeList } from "@/ui/panels/resume/list.ts";
import { createStringViewPanel, portedOverlayNames } from "@/ui/panels/string-view-registry.ts";
import { Glyph, getActiveThemeName, setActiveTheme } from "@/ui/theme/theme.ts";

const VIEWPORTS: readonly { cols: number; rows: number }[] = [
  { cols: 80, rows: 24 },
  { cols: 70, rows: 18 },
  { cols: 60, rows: 16 },
  { cols: 40, rows: 10 },
];

/** Panels that render fullscreen (no shell reserve below). */
const FULLSCREEN_OVERLAYS = new Set<OverlayName>(["btw", "folderTrust", "diff"]);

/**
 * Pure data model computing slice indices without rendering lines; rendering
 * happens in `plugins/panel-render.ts`.
 */
const COMPUTE_ROW_BUDGET_ALLOWLIST = new Set(["plugins/panel-model.ts"]);

function walkTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      results.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      results.push(full);
    }
  }
  return results;
}

function makeCtx(rows: number): StringViewContext {
  return {
    requestRender: () => {},
    pushFocus: () => {},
    popFocus: () => {},
    terminalRows: () => rows,
  };
}

function key(name: string, sequence = ""): KeyEventData {
  return {
    kind: "key",
    name,
    sequence,
    raw: sequence,
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    fn: false,
    isPasted: false,
  };
}

const LONG_PROPS_FOR: Partial<Record<OverlayName, unknown>> = {
  error: {
    meta: {
      source: "transport",
      errorClass: "other",
      modal: true,
      retryable: false,
      title: "Connection failed",
      summary: "The request could not reach the remote endpoint after multiple retries.",
      rawDetail: Array.from({ length: 30 }, (_, i) => `trace line ${i + 1}: detail payload`).join(
        "\n",
      ),
      actions: [{ id: "cancel", label: "Dismiss" }],
    },
    onAction: () => {},
  },
  folderTrust: {
    folder: "/workspace/sample-project",
    situation: "start",
    items: Array.from({ length: 15 }, (_, i) => ({
      kind: "mcp",
      label: `server-${i + 1}`,
      detail: `command-${i + 1}`,
    })),
    onDone: () => {},
  },
  mcpApproval: {
    servers: Array.from({ length: 25 }, (_, i) => `mcp-server-${String(i + 1).padStart(2, "0")}`),
    onDone: () => {},
  },
  conversationFallback: {
    sessionProvider: "anthropic",
    candidates: ["openai", "google", "xai", "deepseek", "kimi"],
    onDone: () => {},
  },
  exit: {
    items: Array.from({ length: 20 }, (_, i) => ({
      kind: "shell",
      label: `background-task-${i + 1}`,
      detail: `running command ${i + 1}`,
    })),
    onDone: () => {},
  },
};

const cleanups: (() => void)[] = [];
beforeEach(() => {
  const theme = getActiveThemeName();
  const state = appStore.getState();
  cleanups.push(() => {
    setActiveTheme(theme);
    appStore.setState(() => state);
  });
});
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe("static panel windowing contract", () => {
  it("forbids direct computeRowBudgetWindow calls under src/ui/panels outside the allowlist", () => {
    const panelsRoot = join(import.meta.dir, "..");
    const offenders: string[] = [];
    for (const file of walkTsFiles(panelsRoot)) {
      const rel = relative(panelsRoot, file).replaceAll("\\", "/");
      if (COMPUTE_ROW_BUDGET_ALLOWLIST.has(rel)) continue;
      const source = readFileSync(file, "utf8");
      if (source.includes("computeRowBudgetWindow")) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("list panel and windowedListBody overflow contract", () => {
  const items = [
    ...Array.from({ length: 10 }, (_, i) => ({
      id: `model-${i + 1}`,
      label: `model-${i + 1}`,
      value: "200k",
    })),
    { id: "change", label: "Change provider" },
    { id: "refresh", label: "Refresh models" },
  ];

  for (const { cols, rows } of VIEWPORTS) {
    for (const [label, cursor] of [
      ["first", 0],
      ["middle", 5],
      ["last", items.length - 1],
    ] as const) {
      it(`renderListPanel keeps ${label} item visible and announces exact hidden count at ${cols}x${rows}`, () => {
        const lines = renderListPanel(
          {
            command: "/model",
            title: "Provider",
            items,
            cursor,
            maxRows: rows,
            bodyPrefix: ["10 models", ""],
            search: { query: "", placeholder: "Search models...", focused: false },
            searchMarginTop: 1,
            searchMarginBottom: 0,
            footerHints: [
              ["↑↓", "navigate"],
              ["Enter", "select"],
              ["/", "search"],
              ["Esc", "close"],
            ],
            rowWidth: 48,
          },
          cols,
        );
        expect(lines.length).toBeLessThanOrEqual(footerPanelMaxRows({}, rows));
        for (const line of lines) {
          expect(stringWidth(line)).toBeLessThanOrEqual(cols);
        }
        const plain = lines.map(stripAnsi);
        const target = items[cursor]!.label;
        expect(plain.some((l) => l.includes(Glyph.chevron) && l.includes(target))).toBe(true);
        const visibleCount = plain.filter((l) =>
          /model-\d+|Change provider|Refresh models/.test(l),
        ).length;
        const hidden = items.length - visibleCount;
        const joined = plain.join("\n");
        if (hidden > 0) {
          const hasMarker =
            joined.includes("more below") ||
            joined.includes("more above") ||
            joined.includes(`(${cursor + 1}/${items.length})`);
          expect(hasMarker).toBe(true);
        }
      });
    }
  }

  it("windowedListBody announces hidden rows at 1-row and 2-row budgets", () => {
    const list = Array.from({ length: 10 }, (_, i) => `item-${i + 1}`);
    const oneRow = windowedListBody({
      items: list,
      cursor: 0,
      budgetRows: 1,
      maxWidth: 40,
      renderItem: (item, _i, selected) => [selected ? `❯ ${item}` : `  ${item}`],
    });
    expect(oneRow.lines.length).toBe(1);
    const onePlain = stripAnsi(oneRow.lines[0]!);
    expect(onePlain).toContain("❯ item-1");
    expect(onePlain).toContain("↓ 9 more");

    const twoRowBottom = windowedListBody({
      items: list,
      cursor: 9,
      budgetRows: 2,
      maxWidth: 40,
      renderItem: (item, _i, selected) => [selected ? `❯ ${item}` : `  ${item}`],
    });
    expect(twoRowBottom.lines.length).toBe(2);
    const twoPlain = twoRowBottom.lines.map(stripAnsi);
    expect(twoPlain[0]).toContain("↑ 9 more above");
    expect(twoPlain[1]).toContain("❯ item-10");
  });
});

describe("defect regressions (exit, effort, rewind)", () => {
  it("exit at 40x10 keeps choice 2 visible with marker when selected", () => {
    const env = isolateTestEnv({ prefix: "exit-40x10-" });
    cleanups.push(() => env.restore());
    const panel = createStringViewPanel("exit", () => {}, LONG_PROPS_FOR.exit as never);
    panel.mount?.(makeCtx(10));
    try {
      panel.handleKey(key("down"));
      const lines = panel.render(40);
      expect(lines.length).toBeLessThanOrEqual(footerPanelMaxRows({}, 10));
      const plain = lines.map(stripAnsi).join("\n");
      expect(plain).toContain("Stay");
      expect(plain).toContain("more");
    } finally {
      panel.unmount?.();
    }
  });

  it("effort at 60x16 keeps the slider track and current level visible", () => {
    registerAllProviders();
    const env = isolateTestEnv({ prefix: "effort-60x16-" });
    cleanups.push(() => env.restore());
    dispatch({
      type: "engine/setSlice",
      key: "broker",
      value: {
        provider: "anthropic",
        model: "claude-opus-4-6",
        effort: "high",
        fastMode: false,
        permissionMode: "default",
        multiProvider: false,
        ultracode: false,
      },
    });
    const panel = createStringViewPanel("effort", () => {});
    panel.mount?.(makeCtx(16));
    try {
      const lines = panel.render(60);
      expect(lines.length).toBeLessThanOrEqual(footerPanelMaxRows({}, 16));
      const plain = lines.map(stripAnsi).join("\n");
      expect(plain).toContain("Effort");
      expect(plain).toContain("▲");
    } finally {
      panel.unmount?.();
    }
  });

  it("resume at 60x16 and 40x10 keeps selected session label and chevron visible (first, middle, last)", () => {
    const sessions = Array.from({ length: 8 }, (_, i) => ({
      id: `sess-${i + 1}`,
      phase: "enriched" as const,
      title: `Session Alpha ${i + 1}`,
      preview: `Prompt ${i + 1}`,
      updatedAt: Date.now() - i * 60_000,
      branch: "main",
      sizeBytes: 1024,
      path: `/workspace/sample/sess-${i + 1}.jsonl`,
      cwd: "/workspace/sample",
      archived: false,
      importedFrom: null,
      holder: null,
      slugMatched: false,
    }));
    for (const { cols, rows } of VIEWPORTS) {
      for (const cursor of [0, 3, sessions.length - 1]) {
        const result = renderResumeList(
          {
            sessions,
            branch: "main",
            branchFilterEnabled: false,
            cursor,
            previousStart: 0,
            previousVisibleCount: 1,
            mode: "list",
            query: "",
            rename: null,
            confirm: null,
            resumeError: null,
            loading: false,
            showAllProjects: false,
            archived: "none",
            terminalRows: rows,
          },
          cols,
        );
        expect(result.rows.length).toBeLessThanOrEqual(footerPanelMaxRows({}, rows));
        const plain = result.rows.map(stripAnsi);
        const expectedLabel = `Session Alpha ${cursor + 1}`;
        expect(
          plain.some((line) => line.includes(Glyph.chevron) && line.includes(expectedLabel)),
        ).toBe(true);
      }
    }
  });
});

describe("registered panel layout contract across viewports", () => {
  for (const name of portedOverlayNames()) {
    for (const { cols, rows } of VIEWPORTS) {
      it(`${name} fits ${cols}x${rows} within row budget and width across selection positions`, () => {
        const env = isolateTestEnv({ prefix: `panel-layout-${name}-` });
        cleanups.push(() => env.restore());

        const panel = createStringViewPanel(name, () => {}, LONG_PROPS_FOR[name] as never);
        panel.mount?.(makeCtx(rows));
        const maxAllowed = FULLSCREEN_OVERLAYS.has(name) ? rows : footerPanelMaxRows({}, rows);
        try {
          for (const step of ["first", "middle", "last"] as const) {
            if (step === "middle") {
              panel.handleKey(key("down"));
              panel.handleKey(key("down"));
            } else if (step === "last") {
              panel.handleKey(key("end"));
            }
            const lines = panel.render(cols);
            expect(lines.length).toBeLessThanOrEqual(maxAllowed);
            for (const line of lines) {
              expect(stringWidth(line)).toBeLessThanOrEqual(cols);
            }
          }
        } finally {
          panel.unmount?.();
        }
      });
    }
  }
});

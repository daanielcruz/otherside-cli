import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { updateConfig } from "@/kernel/config/config.ts";
import { openBrowser } from "@/kernel/std/browser.ts";
import { findGitRoot } from "@/kernel/std/fs/git-root.ts";
import { configRoot, getDisplayPath } from "@/kernel/std/fs/paths.ts";
import { getTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { autoMemDir } from "@/kernel/storage/memory/entrypoint.ts";
import { collectMemoryFiles } from "@/kernel/storage/memory/loader.ts";
import {
  isSessionMemoryEnabled,
  setSessionMemoryEnabled,
} from "@/kernel/storage/memory/session-toggle.ts";
import { recordPanelCommitRef } from "@/store/turn-run/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { listSelectKey } from "@/ui/chrome/list-select-keys.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  footerPanelBodyBudget,
  labelColumnWidth,
  panelContentWidth,
  renderFooterPanel,
  renderPanelRowLine,
  windowedListBody,
} from "@/ui/chrome/string-view-panel.ts";
import { editFileExternally } from "@/ui/input/prompt-editor.ts";
import { buildInstructionRows, type InstructionRow } from "@/ui/panels/memory/rows.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { Color } from "@/ui/theme/theme.ts";

const AUTO_MEMORY_LABEL = "Auto-memory";
const OPEN_FOLDER_LABEL = "Open auto-memory folder";
const TOGGLE_ROW = -1;

interface FolderRow {
  kind: "folder";
  path: string;
  label: string;
  description: string;
}

type MemoryRow = InstructionRow | FolderRow;

/** The row the panel last opened, so reopening it lands where the reader left off. */
let lastOpenedPath: string | null = null;

/** What the reader is told after a file is handed to the editor. */
export function openedFeedback(path: string, opened: boolean, env = process.env): string {
  const shown = getDisplayPath(path);
  if (!opened) {
    return `Couldn't open ${shown} in an editor. If no editor is configured, set $EDITOR, then run /memory again.`;
  }
  const editor = env.EDITOR?.trim();
  const hint = editor
    ? `> Using $EDITOR="${editor}". To change editor, set the $EDITOR environment variable.`
    : "> To use a different editor, set the $EDITOR environment variable.";
  return `Opened ${shown}\n\n${hint}`;
}

/**
 * The instruction files the session loaded, with the auto-memory switch above
 * them and the auto-memory folder below. Enter opens a file in the editor,
 * creating it first when it does not exist yet; Escape closes.
 */
class MemoryPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private readonly rows: MemoryRow[];
  private cursor: number;
  private listStart = 0;
  private pageRows = 1;

  constructor(private readonly close: () => void) {
    const cwd = getTrackedCwd();
    const instructionRows = buildInstructionRows(collectMemoryFiles(cwd), {
      cwd,
      userRoot: configRoot(),
      inRepository: findGitRoot(cwd) !== null,
    });
    this.rows = isSessionMemoryEnabled()
      ? [
          ...instructionRows,
          { kind: "folder", path: autoMemDir(cwd), label: OPEN_FOLDER_LABEL, description: "" },
        ]
      : instructionRows;
    const remembered = this.rows.findIndex((row) => row.path === lastOpenedPath);
    this.cursor = Math.max(0, remembered);
  }

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    ctx.requestRender();
  }

  unmount(): void {
    this.ctx = undefined;
  }

  render(width: number): string[] {
    const contentWidth = panelContentWidth(width);
    const terminalRows = this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
    const spec: FooterPanelSpec = {
      command: "/memory",
      title: "Memory",
      maxRows: terminalRows,
      body: [],
      footerHints: [
        ["Enter", "confirm"],
        ["Esc", "cancel"],
      ],
    };
    const budget = footerPanelBodyBudget(spec, terminalRows, width);

    const toggle = renderPanelRowLine(
      {
        label: AUTO_MEMORY_LABEL,
        value: String(isSessionMemoryEnabled()),
        selected: this.cursor === TOGGLE_ROW,
      },
      contentWidth,
      labelColumnWidth([AUTO_MEMORY_LABEL], 2),
    );
    const column = labelColumnWidth(this.rows.map((row) => row.label));
    const list = this.rows.map((row, index) =>
      renderPanelRowLine(
        {
          label: row.label,
          ...(row.description.length > 0
            ? { value: row.description, valueColor: Color.muted }
            : {}),
          selected: index === this.cursor,
        },
        contentWidth,
        column,
      ),
    );
    const items = [toggle, ...list];
    const windowed = windowedListBody({
      items,
      cursor: this.cursor + 1,
      budgetRows: budget,
      previousStart: this.listStart,
      spacerBeforeIndex: 1,
      renderItem: (line) => [line],
    });
    this.listStart = windowed.from;
    this.pageRows = Math.max(1, windowed.to - windowed.from);
    spec.body = windowed.lines;
    return renderFooterPanel(spec, width);
  }

  handleKey(key: KeyEventData): void {
    if (key.isPasted) return;
    const action = listSelectKey(key, {
      cursor: this.cursor + 1,
      count: this.rows.length + 1,
      pageSize: this.pageRows,
    });
    if (action !== undefined) {
      this.cursor = action.cursor - 1;
      this.ctx?.requestRender();
      if (action.activate) this.choose();
      return;
    }
    if (key.ctrl || key.meta) return;
    switch (key.name) {
      case "return":
        this.choose();
        return;
      case "escape":
        recordPanelCommitRef.current("memory", "Cancelled memory editing");
        this.close();
        return;
    }
  }

  private choose(): void {
    if (this.cursor === TOGGLE_ROW) {
      this.toggleAutoMemory();
      return;
    }
    const row = this.rows[this.cursor];
    if (row === undefined) return;
    if (row.kind === "folder") {
      mkdirSync(row.path, { recursive: true });
      void openBrowser(pathToFileURL(row.path).href);
      return;
    }
    lastOpenedPath = row.path;
    const feedback = openedFeedback(row.path, this.openInEditor(row));
    this.close();
    recordPanelCommitRef.current("memory", feedback);
  }

  private openInEditor(row: InstructionRow): boolean {
    try {
      if (!row.exists) {
        mkdirSync(dirname(row.path), { recursive: true });
        writeFileSync(row.path, "", { flag: "wx" });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
    }
    return editFileExternally(row.path);
  }

  private toggleAutoMemory(): void {
    const next = !isSessionMemoryEnabled();
    // The session holds the new value until the saved setting says the same.
    setSessionMemoryEnabled(next);
    void updateConfig((config) => {
      config.autoMemoryEnabled = next;
    })
      .then(() => setSessionMemoryEnabled(null))
      .catch(() => {})
      .finally(() => this.ctx?.requestRender());
    this.ctx?.requestRender();
  }
}

export function createMemoryPanel(close: () => void): StringViewPanel {
  return new MemoryPanel(close);
}

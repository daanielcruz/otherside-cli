import { statSync } from "node:fs";
import { resolve } from "node:path";
import {
  AGENT_STORE_LABEL,
  agentStoreLocation,
  applyImport,
  applyResultLines,
  discoverProjects,
  type ImportPreview,
  type ImportRow,
  PREVIEW_FOOTER,
  PREVIEW_GROUP_TITLES,
  PREVIEW_GROUPS,
  previewImport,
  previewItems,
  relocateImport,
  relocateResultLine,
  rowExpiryWarning,
  rowLabel,
  rowStatusLabel,
  rowSummary,
  undoImport,
  undoResultLines,
} from "@/engine/import/index.ts";
import { expandHome, homeShortened } from "@/kernel/std/fs/paths.ts";
import { computeListWindow } from "@/kernel/std/list-window.ts";
import { recordPanelCommitRef } from "@/store/turn-run/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.ts";
import { wrapText } from "@/terminal-runtime/text/plain-wrap.ts";
import {
  type FooterPanelSpec,
  footerPanelBodyBudget,
  listOverflowLine,
  panelContentWidth,
  renderFooterPanel,
} from "@/ui/chrome/string-view-panel.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { Color } from "@/ui/theme/theme.ts";

const COMMAND = "/import";
const TITLE = `Import from ${AGENT_STORE_LABEL}`;
const FALLBACK_TERMINAL_ROWS = 24;

type View =
  | { kind: "loading"; text: string }
  | { kind: "list" }
  | { kind: "preview"; preview: ImportPreview; offset: number }
  | { kind: "confirm-undo"; row: ImportRow }
  | { kind: "choose-folder"; row: ImportRow; input: string };

function muted(text: string): string {
  return renderTextWithStyles(text, { color: Color.muted });
}

function wrapped(text: string, width: number, indent: string): string[] {
  return wrapText(text, Math.max(10, width - indent.length)).map((line) => `${indent}${line}`);
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The projects another agent kept on this machine, one row each. Enter previews a
 * project and Enter again imports it; `u` undoes an import; `f` says where a
 * project lives now. An import or an undo closes the panel and leaves one result
 * line; a refusal stays here.
 */
class ImportPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private rows: ImportRow[] = [];
  private cursor = 0;
  private view: View = { kind: "loading", text: "Looking for projects…" };
  private error: string | null = null;
  /** The furthest a long preview scrolls, as its last render measured it. */
  private lastScrollOffset = 0;
  /** First body row the list showed last; the list slides only when the cursor leaves it. */
  private listStart = 0;
  private readonly location = agentStoreLocation();

  constructor(private readonly close: () => void) {
    void this.reload();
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
    const errorLines =
      this.error === null
        ? []
        : [
            ...wrapped(this.error, contentWidth, "").map((line) =>
              renderTextWithStyles(line, { color: Color.error }),
            ),
            "",
          ];
    const terminalRows = this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
    const spec: FooterPanelSpec = {
      command: COMMAND,
      title: TITLE,
      flushTop: true,
      maxRows: terminalRows,
      body: [],
      footerHints: this.hints(),
    };
    const budget = Math.max(
      1,
      footerPanelBodyBudget(spec, terminalRows, width) - errorLines.length,
    );
    spec.body = [...errorLines, ...this.body(contentWidth, budget)];
    return renderFooterPanel(spec, width);
  }

  private hints(): [string, string][] {
    switch (this.view.kind) {
      case "loading":
        return [["Esc", "close"]];
      case "list":
        return this.listHints();
      case "preview":
        return this.view.preview.directory === null
          ? [
              ["f", "choose folder"],
              ["Esc", "back"],
            ]
          : [
              ["Enter", "import"],
              ["↑↓", "scroll"],
              ["Esc", "back"],
            ];
      case "confirm-undo":
        return [
          ["y", "undo"],
          ["Esc", "keep"],
        ];
      case "choose-folder":
        return [
          ["Enter", "confirm"],
          ["Esc", "back"],
        ];
    }
  }

  private body(width: number, budget: number): string[] {
    switch (this.view.kind) {
      case "loading":
        return [muted(this.view.text)];
      case "list":
        return this.visibleList(width, budget);
      case "preview":
        return this.scrolled(this.previewBody(this.view.preview, width), this.view.offset, budget);
      case "confirm-undo":
        return wrapped(
          `Undo the import of ${rowLabel(this.view.row, homeShortened)}? Files changed since the import and sessions continued from it stay.`,
          width,
          "",
        );
      case "choose-folder":
        return [
          ...wrapped(`Where does ${rowLabel(this.view.row, homeShortened)} live now?`, width, ""),
          "",
          `> ${this.view.input}█`,
          ...this.view.row.candidates.map((candidate) => muted(`  ${homeShortened(candidate)}`)),
        ];
    }
  }

  /** The rows that fit, keeping the selected project's lines in view. */
  private visibleList(width: number, budget: number): string[] {
    const blocks = this.rows.map((row, index) => this.rowLines(row, index === this.cursor, width));
    if (blocks.length === 0)
      return [muted(`No ${AGENT_STORE_LABEL} projects found on this machine.`)];
    const lines = blocks.flat();
    if (lines.length <= budget) return lines;
    const size = budget > 2 ? budget - 2 : 1;
    const head = blocks.slice(0, this.cursor).reduce((sum, block) => sum + block.length, 0);
    const tail = head + (blocks[this.cursor]?.length ?? 1) - 1;
    const tailFirst = computeListWindow({
      cursor: tail,
      total: lines.length,
      size,
      anchor: "edge",
      previousStart: this.listStart,
    });
    const shown = computeListWindow({
      cursor: head,
      total: lines.length,
      size,
      anchor: "edge",
      previousStart: tailFirst.from,
    });
    this.listStart = shown.from;
    const slice = lines.slice(shown.from, shown.to);
    if (budget <= 1) return slice;
    if (budget === 2) {
      if (shown.above > 0) return [listOverflowLine("up", shown.above, "above", 2), ...slice];
      if (shown.below > 0) return [...slice, listOverflowLine("down", shown.below, "below", 2)];
      return slice;
    }
    return [
      shown.above > 0 ? listOverflowLine("up", shown.above, "above", 2) : "",
      ...slice,
      shown.below > 0 ? listOverflowLine("down", shown.below, "below", 2) : "",
    ];
  }

  private rowLines(row: ImportRow, selected: boolean, width: number): string[] {
    const marker = selected ? "❯ " : "  ";
    const label = rowLabel(row, homeShortened);
    const status = rowStatusLabel(row);
    const head = `${marker}${label}`;
    const bold = (line: string): string =>
      selected ? renderTextWithStyles(line, { bold: true }) : line;
    const lines: string[] = [];
    if (head.length + status.length + 2 <= width) {
      const gap = " ".repeat(Math.max(2, width - head.length - status.length));
      lines.push(`${bold(head)}${gap}${muted(status)}`);
    } else {
      lines.push(
        ...wrapped(label, width, marker).map((line, at) => (at === 0 ? bold(line) : line)),
      );
      lines.push(muted(`    ${status}`));
    }
    const summary = rowSummary(row);
    if (summary.length > 0) lines.push(...wrapped(summary, width, "    ").map(muted));
    const warning = rowExpiryWarning(row);
    if (warning !== null) {
      lines.push(
        ...wrapped(warning, width, "    ").map((line) =>
          renderTextWithStyles(line, { color: Color.warning }),
        ),
      );
    }
    return lines;
  }

  private listHints(): [string, string][] {
    const row = this.rows[this.cursor];
    const hints: [string, string][] = [["Enter", "preview"]];
    if (row !== undefined && row.importedSessions > 0) hints.push(["u", "undo"]);
    if (row !== undefined && row.directoryState !== "found") hints.push(["f", "folder"]);
    hints.push(["Esc", "close"]);
    return hints;
  }

  private previewBody(preview: ImportPreview, width: number): string[] {
    const lines = wrapped(
      `Import ${rowLabel(preview.row, homeShortened)} from ${AGENT_STORE_LABEL}`,
      width,
      "",
    ).map((line) => renderTextWithStyles(line, { bold: true }));
    const items = previewItems(preview);
    for (const group of PREVIEW_GROUPS) {
      const grouped = items.filter((item) => item.group === group);
      if (grouped.length === 0) continue;
      lines.push("", renderTextWithStyles(PREVIEW_GROUP_TITLES[group], { bold: true }));
      for (const item of grouped) {
        lines.push(...wrapped(item.title, width, "  "));
        if (item.detail.length > 0) lines.push(...wrapped(item.detail, width, "    ").map(muted));
      }
    }
    lines.push("", ...wrapped(PREVIEW_FOOTER, width, "").map(muted));
    return lines;
  }

  /** The window of a long body at `offset`, with a marker while more lies below it. */
  private scrolled(lines: string[], offset: number, budget: number): string[] {
    this.lastScrollOffset = Math.max(0, lines.length - budget);
    if (lines.length <= budget) return lines;
    if (offset >= this.lastScrollOffset) return lines.slice(this.lastScrollOffset);
    const visible = lines.slice(offset, offset + budget - 1);
    return [
      ...visible,
      listOverflowLine("down", lines.length - offset - visible.length, undefined, 2),
    ];
  }

  handleKey(key: KeyEventData): void {
    if (key.ctrl || key.meta || key.isPasted) {
      if (key.isPasted && this.view.kind === "choose-folder") this.typeFolder(key.sequence ?? "");
      return;
    }
    switch (this.view.kind) {
      case "loading":
        if (key.name === "escape") this.close();
        return;
      case "list":
        this.handleListKey(key);
        return;
      case "preview":
        this.handlePreviewKey(key, this.view);
        return;
      case "confirm-undo":
        if (key.name === "y") void this.undo(this.view.row);
        else if (key.name === "escape" || key.name === "n") this.show({ kind: "list" });
        return;
      case "choose-folder":
        this.handleFolderKey(key, this.view);
        return;
    }
  }

  private handleListKey(key: KeyEventData): void {
    const row = this.rows[this.cursor];
    switch (key.name) {
      case "up":
        this.cursor = Math.max(0, this.cursor - 1);
        this.ctx?.requestRender();
        return;
      case "down":
        this.cursor = Math.min(this.rows.length - 1, this.cursor + 1);
        this.ctx?.requestRender();
        return;
      case "return":
        if (row !== undefined) void this.openPreview(row);
        return;
      case "u":
        if (row !== undefined && row.importedSessions > 0) this.show({ kind: "confirm-undo", row });
        return;
      case "f":
        if (row !== undefined) this.chooseFolder(row);
        return;
      case "escape":
        this.close();
        return;
    }
  }

  private handlePreviewKey(key: KeyEventData, view: Extract<View, { kind: "preview" }>): void {
    switch (key.name) {
      case "up":
        this.show({ ...view, offset: Math.max(0, view.offset - 1) });
        return;
      case "down":
        this.show({ ...view, offset: Math.min(this.lastScrollOffset, view.offset + 1) });
        return;
      case "return":
        if (view.preview.directory !== null) void this.apply(view.preview);
        return;
      case "f":
        this.chooseFolder(view.preview.row);
        return;
      case "escape":
        this.show({ kind: "list" });
        return;
    }
  }

  private handleFolderKey(key: KeyEventData, view: Extract<View, { kind: "choose-folder" }>): void {
    if (key.name === "escape") {
      this.show({ kind: "list" });
      return;
    }
    if (key.name === "return") {
      void this.placeFolder(view.row, resolve(expandHome(view.input.trim())));
      return;
    }
    if (key.name === "backspace") {
      this.show({ ...view, input: view.input.slice(0, -1) });
      return;
    }
    this.typeFolder(key.sequence ?? "");
  }

  private typeFolder(text: string): void {
    if (this.view.kind !== "choose-folder") return;
    const printable = text.replace(/[\u0000-\u001f\u007f]/g, "");
    if (printable.length === 0) return;
    this.show({ ...this.view, input: this.view.input + printable });
  }

  private chooseFolder(row: ImportRow): void {
    const suggestion = row.candidates[0] ?? row.directory ?? "";
    this.show({
      kind: "choose-folder",
      row,
      input: suggestion === "" ? "" : homeShortened(suggestion),
    });
  }

  private async placeFolder(row: ImportRow, directory: string): Promise<void> {
    if (!isDirectory(directory)) {
      this.fail(`Not a folder: ${homeShortened(directory)}`);
      return;
    }
    if (row.importedSessions > 0 && row.directory !== null) {
      await this.run(async () => {
        const result = await relocateImport(row.directory ?? directory, directory);
        this.finish(relocateResultLine(result, homeShortened));
      });
      return;
    }
    await this.openPreview(row, directory);
  }

  private async openPreview(row: ImportRow, directory?: string): Promise<void> {
    await this.run(async () => {
      this.show({ kind: "loading", text: `Reading ${rowLabel(row, homeShortened)}…` });
      const preview = await previewImport({
        location: this.location,
        row,
        ...(directory !== undefined ? { directory } : {}),
      });
      this.show({ kind: "preview", preview, offset: 0 });
    });
  }

  private async apply(preview: ImportPreview): Promise<void> {
    await this.run(async () => {
      this.show({ kind: "loading", text: "Importing…" });
      const result = await applyImport({
        location: this.location,
        row: preview.row,
        digest: preview.digest,
        ...(preview.directory !== null && preview.directory !== preview.row.directory
          ? { directory: preview.directory }
          : {}),
      });
      this.finish(applyResultLines(result, homeShortened).join("\n"));
    });
  }

  private async undo(row: ImportRow): Promise<void> {
    if (row.directory === null) return;
    const directory = row.directory;
    await this.run(async () => {
      this.show({ kind: "loading", text: "Undoing…" });
      this.finish(undoResultLines(await undoImport(directory), homeShortened).join("\n"));
    });
  }

  private async reload(): Promise<void> {
    await this.run(async () => {
      this.rows = await discoverProjects(this.location);
      this.cursor = Math.min(this.cursor, Math.max(0, this.rows.length - 1));
      this.show({ kind: "list" });
    });
  }

  /** A refusal or failure stays in the panel, back on the list. */
  private async run(work: () => Promise<void>): Promise<void> {
    this.error = null;
    try {
      await work();
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
    }
  }

  private fail(message: string): void {
    this.error = message;
    this.show({ kind: "list" });
  }

  private finish(feedback: string): void {
    this.close();
    recordPanelCommitRef.current("import", feedback);
  }

  private show(view: View): void {
    this.view = view;
    this.ctx?.requestRender();
  }
}

export function createImportPanel(close: () => void): StringViewPanel {
  return new ImportPanel(close);
}

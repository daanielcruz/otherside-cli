import type { ErrorActionId, ErrorMeta } from "@/engine/transport/error-meta.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { wrapAnsi, wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import {
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  footerPanelBodyBudget,
  renderFooterPanel,
  scrollBodyLines,
  scrollKeyAction,
} from "@/ui/chrome/string-view-panel.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";
import { withUrlLinks } from "@/ui/transcript/entry-text.ts";

const RAW_DETAIL_CAP = 4000;
const CONTENT_PAD = 2;

const FALLBACK_META: ErrorMeta = {
  source: "transport",
  errorClass: "other",
  modal: true,
  retryable: false,
  title: "Error",
  summary: "An error occurred.",
  rawDetail: "",
  actions: [{ id: "cancel", label: "Dismiss" }],
};

class ErrorPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private selected = 0;
  private localRawExpanded = false;
  private detailScrollOffset = 0;
  private detailMaxScrollOffset = 0;
  private detailPageRows = 1;
  private readonly propsMeta: ErrorMeta | null;
  private readonly onAction: (id: ErrorActionId) => void;

  constructor(
    private readonly close: () => void,
    props?: unknown,
  ) {
    this.propsMeta = narrowErrorMeta(props);
    this.onAction = narrowErrorAction(props);
  }

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    ctx.requestRender();
  }

  unmount(): void {
    this.ctx = undefined;
  }

  render(width: number): string[] {
    const { meta, rawExpanded } = this.readState();
    const count = meta.actions.length;
    if (count > 0) this.selected = Math.max(0, Math.min(count - 1, this.selected));

    const contentWidth = Math.max(1, width - CONTENT_PAD * 2);
    const terminalRows = this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
    const summaryLines: string[] = [];
    // A summary can name the page that resolves the error (an account to verify).
    for (const line of wrapPlain(withUrlLinks(meta.summary), contentWidth)) {
      summaryLines.push(renderTextWithStyles(line, { color: Color.text }));
    }

    const actionLines = meta.actions.map((action, idx) => {
      const isSelected = idx === this.selected;
      const marker = renderTextWithStyles(isSelected ? Glyph.chevron : "  ", {
        color: isSelected ? Color.panelAccent : Color.muted,
      });
      const label = renderTextWithStyles(`${idx + 1}. ${action.label}`, {
        color: isSelected ? Color.panelAccent : Color.text,
      });
      return marker + label;
    });

    const toggleLine = renderTextWithStyles(
      rawExpanded
        ? `${Glyph.triangleFilled} Hide details (d)`
        : `${Glyph.triangle} Show details (d)`,
      { color: Color.muted },
    );

    const detailLines: string[] = [];
    if (rawExpanded && meta.rawDetail.length > 0) {
      const rawDetail =
        meta.rawDetail.length > RAW_DETAIL_CAP
          ? meta.rawDetail.slice(0, RAW_DETAIL_CAP)
          : meta.rawDetail;
      for (const line of wrapAnsi(rawDetail, contentWidth, {
        hard: true,
        trim: false,
        wordWrap: true,
      }).split("\n")) {
        detailLines.push(renderTextWithStyles(line, { color: Color.muted }));
      }
    }

    const spec: FooterPanelSpec = {
      title: meta.title,
      maxRows: terminalRows,
      footerHints: [
        ["Enter", "confirm"],
        ["d", "details"],
        ...(rawExpanded && detailLines.length > 0
          ? ([["PgUp/PgDn", "scroll"]] as [string, string][])
          : []),
        ["Esc", "cancel"],
      ],
      body: [],
    };
    const budget = footerPanelBodyBudget(spec, terminalRows, width);
    const fixed = [...summaryLines, "", ...actionLines, "", toggleLine];
    if (fixed.length + detailLines.length <= budget) {
      this.detailScrollOffset = 0;
      this.detailMaxScrollOffset = 0;
      this.detailPageRows = budget;
      spec.body = [...fixed, ...detailLines];
      return renderFooterPanel(spec, width);
    }

    if (detailLines.length > 0) {
      const compactFixed = [...summaryLines, ...actionLines, toggleLine];
      const header = fixed.length < budget ? fixed : compactFixed;
      const detailBudget = budget - header.length;
      if (detailBudget >= 1) {
        const scrolled = scrollBodyLines({
          lines: detailLines,
          offset: this.detailScrollOffset,
          budgetRows: detailBudget,
        });
        this.detailScrollOffset = scrolled.offset;
        this.detailMaxScrollOffset = scrolled.maxOffset;
        this.detailPageRows = scrolled.pageSize;
        spec.body = [...header, ...scrolled.lines];
        return renderFooterPanel(spec, width);
      }
    }

    const scrolled = scrollBodyLines({
      lines: [...fixed, ...detailLines],
      offset: this.detailScrollOffset,
      budgetRows: budget,
    });
    this.detailScrollOffset = scrolled.offset;
    this.detailMaxScrollOffset = scrolled.maxOffset;
    this.detailPageRows = scrolled.pageSize;
    spec.body = scrolled.lines;
    return renderFooterPanel(spec, width);
  }

  handleKey(key: KeyEventData): void {
    const { meta } = this.readState();
    const count = meta.actions.length;

    const nextScroll = scrollKeyAction(key, {
      offset: this.detailScrollOffset,
      maxOffset: this.detailMaxScrollOffset,
      pageSize: this.detailPageRows,
      pageOnly: count > 1,
    });
    if (nextScroll !== undefined) {
      this.detailScrollOffset = nextScroll;
      this.ctx?.requestRender();
      return;
    }

    switch (key.name) {
      case "up":
        this.move(-1, count);
        return;
      case "down":
        this.move(1, count);
        return;
      case "tab":
        this.move(key.shift ? -1 : 1, count);
        return;
      case "return":
        this.activate();
        return;
      case "escape":
        this.runAction("cancel");
        return;
    }

    if (key.sequence === "d" || key.sequence === "D") {
      this.toggleRaw();
      return;
    }

    const digit = Number.parseInt(key.sequence ?? "", 10);
    if (Number.isInteger(digit) && digit >= 1 && digit <= count) {
      this.selected = digit - 1;
      this.activate();
    }
  }

  private readState(): {
    meta: ErrorMeta;
    rawExpanded: boolean;
  } {
    return {
      meta: this.propsMeta ?? FALLBACK_META,
      rawExpanded: this.localRawExpanded,
    };
  }

  private move(delta: number, count: number): void {
    if (count <= 0) return;
    this.selected = (this.selected + delta + count) % count;
    this.ctx?.requestRender();
  }

  private toggleRaw(): void {
    this.localRawExpanded = !this.localRawExpanded;
    this.detailScrollOffset = 0;
    this.ctx?.requestRender();
  }

  private activate(): void {
    const { meta } = this.readState();
    const action = meta.actions[this.selected];
    if (action) this.runAction(action.id);
  }

  private runAction(id: ErrorActionId): void {
    this.close();
    this.onAction(id);
  }
}

function narrowErrorAction(props: unknown): (id: ErrorActionId) => void {
  const action =
    typeof props === "object" && props !== null
      ? (props as Record<string, unknown>).onAction
      : undefined;
  if (typeof action !== "function") throw new TypeError("Error panels require an onAction handler");
  return action as (id: ErrorActionId) => void;
}

function narrowErrorMeta(props: unknown): ErrorMeta | null {
  if (typeof props !== "object" || props === null) return null;
  const record = props as Record<string, unknown>;

  if (isErrorMetaShape(record)) return record as unknown as ErrorMeta;

  if (typeof record.meta === "object" && record.meta !== null && isErrorMetaShape(record.meta)) {
    return record.meta as unknown as ErrorMeta;
  }

  return null;
}

function isErrorMetaShape(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.title === "string" &&
    typeof r.summary === "string" &&
    typeof r.rawDetail === "string" &&
    Array.isArray(r.actions)
  );
}

function wrapPlain(text: string, width: number): string[] {
  if (text.length === 0) return [""];
  return wrapProse(text, width);
}

export function createErrorPanel(close: () => void, props?: unknown): StringViewPanel {
  return new ErrorPanel(close, props);
}

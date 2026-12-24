import { peek as peekQuestion } from "@/kernel/channels/ask.ts";
import {
  mountPermissionPrompt,
  type PendingPermission,
  PermissionResults,
  peek,
} from "@/kernel/channels/permission.ts";
import { voiceConversationStore } from "@/store/voice-conversation/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type {
  StringComponent,
  StringViewContext,
} from "@/terminal-runtime/string-view/component.js";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { fieldWithCaret } from "@/ui/chrome/field-caret.ts";
import { typedText } from "@/ui/chrome/key-input.ts";
import { hintFor, hintPair } from "@/ui/chrome/panel-hints.ts";
import { isCtrlC, panelKey } from "@/ui/chrome/panel-keys.ts";
import { cycleStringViewPermissionMode } from "@/ui/chrome/status/string-view-state.ts";
import { FRAME_BOTTOM_MARGIN } from "@/ui/chrome/string-view-chrome-region.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  footerPanelBodyBudget,
  listOverflowLine,
  panelDashedRuleLine,
  renderFooterPanel,
  renderPanelChoiceRowLines,
} from "@/ui/chrome/string-view-panel.ts";
import { voiceStatusRows } from "@/ui/chrome/string-view-voice-conversation.ts";
import { isTypingInPrompt, mayTakeKeyboard, subscribeTypingHold } from "@/ui/input/typing-hold.ts";
import { armPermissionPromptNotification } from "@/ui/panels/permission/notification.ts";
import {
  bashRuleContentOf,
  buildGenericOptions,
  type LabelSegment,
  type PermissionOptionKind,
  type PermissionOptionRow,
  resultFor,
} from "@/ui/panels/permission/options.ts";
import {
  answeredByChoicesAlone,
  isComputerUseReview,
  mcpDisplayFor,
  permissionTitle,
  styledProseLines,
  type ToolPresentation,
  toolPresentation,
} from "@/ui/panels/permission/tool-presentation.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

/** Columns the prompt's rows sit in from the frame's edge. */
const PANEL_PAD_X = 1;
/** The frame assumed before the first render has measured one. */
const DEFAULT_FRAME_WIDTH = 80;
/** Leave room for both numbered choices and the cancel hint. */
const MIN_REVIEW_COLUMNS = 16;
/** Cells kept clear beside a grant that names the working directory on its one row. */
const GRANT_LABEL_MARGIN = 16;

function grantLabelWidthFor(frameWidth: number): number {
  return frameWidth - GRANT_LABEL_MARGIN;
}
const PREFIX_LEAD = "Yes, and don't ask again for: ";
const PREFIX_PLACEHOLDER = "command prefix (e.g., npm run *)";

/** Footer surface for the head of the permission queue. */
export class StringViewPermissionPrompt implements StringComponent {
  private ctx: StringViewContext | undefined;
  private terminal: ReturnType<typeof mountPermissionPrompt> | undefined;
  private localReview: { id: string; columns: number | undefined; rows: number } | undefined;
  private unsubscribeTyping: (() => void) | undefined;
  private pending: PendingPermission | null = null;
  private cursor = 0;
  private amendMode = false;
  private amendDraft = "";
  private prefixDraft: string | null = null;
  private notification: ReturnType<typeof armPermissionPromptNotification> | null = null;
  private mountGeneration = 0;
  private frameWidth = process.stdout.columns ?? DEFAULT_FRAME_WIDTH;

  mount(ctx: StringViewContext): void {
    this.unmount();
    this.ctx = ctx;
    const generation = ++this.mountGeneration;
    const refresh = () => this.updatePending(this.shownOf(peek()));
    this.terminal = mountPermissionPrompt(refresh);
    this.unsubscribeTyping = subscribeTypingHold(refresh);

    // A request may predate the root mount. Reassert its focus after sibling
    // components finish mounting so the permission surface still owns input.
    queueMicrotask(() => {
      if (generation !== this.mountGeneration || this.pending === null || this.ctx !== ctx) return;
      ctx.pushFocus(this);
      ctx.requestRender();
    });
  }

  unmount(): void {
    this.mountGeneration += 1;
    this.terminal?.unmount();
    this.terminal = undefined;
    this.localReview = undefined;
    this.unsubscribeTyping?.();
    this.unsubscribeTyping = undefined;
    this.notification?.cancel();
    this.notification = null;
    this.ctx?.popFocus(this);
    this.ctx = undefined;
    this.pending = null;
    this.resetDrafts();
  }

  render(width: number): string[] {
    const pending = this.pending;
    if (pending === null) return [];
    // Keys read the choices this frame drew, and a grant's label is fitted to it.
    this.frameWidth = Math.max(1, Math.floor(width));
    this.localReview = undefined;
    const contentWidth = Math.max(1, this.frameWidth - PANEL_PAD_X * 2);
    const presentation = toolPresentation(pending, contentWidth);
    if (presentation.blocked) return presentation.body;
    const rows = this.renderGenericPanel(pending, presentation, contentWidth);
    if (!pending.localOnly) return rows;
    if (!this.fitsLocalReview(rows.length)) {
      return [
        ...styledProseLines(
          "Approval blocked: the full action does not fit.",
          this.frameWidth,
          Color.warning,
        ),
        ...styledProseLines(
          "Enlarge the terminal or press Esc to decline and send less text.",
          this.frameWidth,
          Color.text,
        ),
      ];
    }
    this.localReview = { id: pending.id, columns: process.stdout.columns, rows: rows.length };
    return rows;
  }

  /** The root keeps the footer's tail. Only rows below this panel count against it. */
  private fitsLocalReview(rows: number): boolean {
    if (peekQuestion() || isTypingInPrompt()) return false;
    const height = this.ctx?.terminalRows?.() ?? 0;
    const voice = voiceConversationStore.getState();
    const voiceRows = voice.active ? voiceStatusRows(voice, this.frameWidth).length : 0;
    return (
      this.frameWidth >= MIN_REVIEW_COLUMNS &&
      rows + voiceRows + FRAME_BOTTOM_MARGIN.length <= height
    );
  }

  handleKey(key: KeyEventData): boolean {
    const pending = this.pending;
    if (pending === null) return false;
    if (isCtrlC(key)) {
      this.dismiss(pending);
      return true;
    }
    if (pending.localOnly) {
      if (key.name === "escape") {
        this.dismiss(pending);
        return true;
      }
      const review = this.localReview;
      if (
        key.isPasted ||
        review?.id !== pending.id ||
        review.columns !== process.stdout.columns ||
        !this.fitsLocalReview(review.rows)
      )
        return true;
    }
    this.notification?.markInteraction();

    const options = this.optionsFor(pending);
    const selected = options[this.cursor];
    const prefixFocused = this.isPrefixEditable(pending) && selected?.kind === "allow_always";

    const panelAction = panelKey(key);
    if (panelAction === "close" || panelAction === "back") {
      this.dismiss(pending);
      return true;
    }

    // The mode cycle belongs to the whole session, so it answers here too: the chat's
    // shift+tab cannot reach the keyboard while this surface holds it.
    if (key.shift && key.name === "tab") {
      cycleStringViewPermissionMode();
      this.ctx?.requestRender();
      return true;
    }

    if (key.name === "tab" && this.takesNote(pending)) {
      if (isAmendable(selected) || this.amendMode) {
        this.amendMode = !this.amendMode;
        this.ctx?.requestRender();
      }
      return true;
    }

    if (key.name === "backspace" || key.name === "delete") {
      if (prefixFocused) {
        this.prefixDraft = this.prefixValue(pending).slice(0, -1);
        this.ctx?.requestRender();
        return true;
      }
      if (this.amendMode) {
        this.amendDraft = this.amendDraft.slice(0, -1);
        this.ctx?.requestRender();
        return true;
      }
    }

    const input = typedText(key);
    if (prefixFocused && input.length > 0) {
      this.prefixDraft = this.prefixValue(pending) + input;
      this.ctx?.requestRender();
      return true;
    }
    if (this.amendMode && input.length > 0) {
      this.amendDraft += input;
      this.ctx?.requestRender();
      return true;
    }

    if (key.name === "up") {
      this.moveCursor(-1, options.length);
      return true;
    }
    if (key.name === "down") {
      this.moveCursor(1, options.length);
      return true;
    }
    if (panelAction === "confirm") {
      this.activate(pending, options);
      return true;
    }

    const direct = options.find((option) => option.key === input);
    if (direct !== undefined) {
      this.answerWith(pending, direct.kind);
      return true;
    }

    return true;
  }

  /** The request to show: the queue's head, unless it would land on someone typing. */
  private shownOf(head: PendingPermission | null): PendingPermission | null {
    return mayTakeKeyboard(this.pending !== null) ? head : null;
  }

  private updatePending(next: PendingPermission | null): void {
    const previous = this.pending;
    if (previous?.id === next?.id) {
      this.pending = next;
      this.ctx?.requestRender();
      return;
    }

    this.notification?.cancel();
    this.notification = null;
    if (previous !== null) this.ctx?.popFocus(this);

    this.pending = next;
    this.resetDrafts();
    if (next !== null) {
      this.notification = armPermissionPromptNotification(next);
      this.ctx?.pushFocus(this);
    }
    this.ctx?.requestRender();
  }

  private resetDrafts(): void {
    this.cursor = 0;
    this.amendMode = false;
    this.amendDraft = "";
    this.prefixDraft = null;
  }

  /**
   * `Esc to cancel`, plus `Tab to amend` while the focused answer takes a note and
   * none is being written. The mode cycle still answers Shift+Tab here, unadvertised.
   */
  private footerHints(pending: PendingPermission, selected: PermissionOptionRow | undefined) {
    const offersAmend = this.takesNote(pending) && isAmendable(selected) && !this.amendMode;
    return [hintFor("cancel"), ...(offersAmend ? [hintFor("amend")] : [])].map(hintPair);
  }

  private takesNote(pending: PendingPermission): boolean {
    return !isComputerUseReview(pending) && !answeredByChoicesAlone(pending);
  }

  private optionsFor(pending: PendingPermission): PermissionOptionRow[] {
    const mcp = mcpDisplayFor(pending);
    return buildGenericOptions({
      pending,
      mcp: mcp === null ? null : { label: mcp.label, cwd: process.cwd() },
      grantLabelWidth: grantLabelWidthFor(this.frameWidth),
    });
  }

  private moveCursor(delta: number, count: number): void {
    if (count <= 0) return;
    this.cursor = Math.max(0, Math.min(count - 1, this.cursor + delta));
    this.ctx?.requestRender();
  }

  /** Esc refuses the call outright, a note being written or not. */
  private dismiss(pending: PendingPermission): void {
    this.terminal?.answer(pending.id, PermissionResults.deny());
  }

  private activate(pending: PendingPermission, options: PermissionOptionRow[]): void {
    const choice = options[this.cursor];
    if (choice !== undefined) this.answerWith(pending, choice.kind);
  }

  private answerWith(pending: PendingPermission, kind: PermissionOptionKind): void {
    this.terminal?.answer(
      pending.id,
      resultFor(
        kind,
        this.ruleForKind(pending, kind),
        pending.toolName,
        this.amendDraft,
        pending.editDirectory,
        pending.suggestions,
        pending.rules,
      ),
    );
  }

  private isPrefixEditable(pending: PendingPermission): boolean {
    return pending.toolName === "Bash" && pending.rule !== null;
  }

  private prefixValue(pending: PendingPermission): string {
    return this.prefixDraft ?? (pending.rule === null ? "" : bashRuleContentOf(pending.rule));
  }

  private ruleForKind(pending: PendingPermission, kind: PermissionOptionKind): string | null {
    if (kind !== "allow_always" || !this.isPrefixEditable(pending)) return pending.rule;
    const draft = this.prefixDraft?.trim();
    return draft ? `Bash(${draft})` : pending.rule;
  }

  private renderGenericPanel(
    pending: PendingPermission,
    presentation: ToolPresentation,
    contentWidth: number,
  ): string[] {
    const frameWidth = this.frameWidth;
    const options = this.optionsFor(pending);
    const compact = isComputerUseReview(pending);
    const title = permissionTitle(presentation.title, pending.source);
    // Rows sit at the panel inset; the dashed frame around a call's content alone runs edge to edge.
    const previewRows: string[] = [];
    const actionRows: string[] = [];
    const placeInto = (target: string[], lines: readonly string[], inset = 0): void => {
      const lead = " ".repeat(PANEL_PAD_X + inset);
      for (const line of lines) target.push(line.length > 0 ? lead + line : line);
    };

    placeInto(previewRows, presentation.body, presentation.bodyInset);
    if (presentation.framed !== null) {
      const rule = panelDashedRuleLine(frameWidth);
      previewRows.push(rule);
      placeInto(previewRows, presentation.framed);
      previewRows.push(rule);
    } else {
      previewRows.push("");
    }
    if (presentation.warning !== null) {
      placeInto(
        previewRows,
        styledProseLines(`${Glyph.warning} ${presentation.warning}`, contentWidth, Color.warning),
      );
      previewRows.push("");
    }
    if (presentation.reason !== null) {
      placeInto(previewRows, styledProseLines(presentation.reason, contentWidth, Color.text));
      if (!compact) previewRows.push("");
    }
    placeInto(
      actionRows,
      wrapProse(styledSegments(presentation.question, Color.text), contentWidth),
    );

    // A choice's label runs on to the frame's right edge before it wraps.
    const choiceWidth = frameWidth - PANEL_PAD_X;
    options.forEach((option, index) => {
      placeInto(
        actionRows,
        this.renderOptionRow(pending, option, index === this.cursor, choiceWidth),
      );
    });

    const hints = answeredByChoicesAlone(pending)
      ? undefined
      : this.footerHints(pending, options[this.cursor]);
    // Local-only approvals measure the unclipped height and block approval if the full action
    // does not fit; all other prompts trim only the preview so choices stay on screen.
    const terminalRows = this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
    const maxRows = pending.localOnly
      ? Number.MAX_SAFE_INTEGER
      : Math.max(1, terminalRows - FRAME_BOTTOM_MARGIN.length);
    const spec: FooterPanelSpec = {
      title,
      paddingX: PANEL_PAD_X,
      bodyPaddingX: 0,
      flushTop: compact || presentation.framed !== null,
      footerMarginTop: compact ? 0 : undefined,
      footerHints: hints,
      footerItalic: false,
      fullscreen: true,
      maxRows,
      body: [],
    };
    const budget = footerPanelBodyBudget(spec, maxRows, frameWidth);
    if (previewRows.length + actionRows.length <= budget) {
      spec.body = [...previewRows, ...actionRows];
    } else {
      const previewBudget = Math.max(0, budget - actionRows.length);
      const trimmedPreview =
        previewBudget === 0
          ? []
          : previewBudget === 1
            ? [listOverflowLine("down", previewRows.length, undefined, PANEL_PAD_X)]
            : [
                ...previewRows.slice(0, previewBudget - 1),
                listOverflowLine(
                  "down",
                  previewRows.length - (previewBudget - 1),
                  undefined,
                  PANEL_PAD_X,
                ),
              ];
      spec.body = [...trimmedPreview, ...actionRows];
    }
    return renderFooterPanel(spec, frameWidth);
  }

  private renderOptionRow(
    pending: PendingPermission,
    option: PermissionOptionRow,
    selected: boolean,
    contentWidth: number,
  ): string[] {
    const row = { key: option.key, label: option.label, selected };
    if (option.kind === "allow_always" && this.isPrefixEditable(pending)) {
      const value = this.prefixValue(pending);
      const lead = renderTextWithStyles(PREFIX_LEAD, {
        color: selected ? Color.panelAccent : Color.text,
      });
      const field = selected
        ? fieldWithCaret(value, value.length, PREFIX_PLACEHOLDER)
        : renderTextWithStyles(value || PREFIX_PLACEHOLDER, {
            color: value ? Color.text : Color.muted,
          });
      return renderPanelChoiceRowLines({ ...row, styledLabel: lead + field }, contentWidth);
    }

    if (this.amendMode && selected && isAmendable(option)) {
      const lead = renderTextWithStyles(`${option.label}, `, { color: Color.panelAccent });
      const field = fieldWithCaret(
        this.amendDraft,
        this.amendDraft.length,
        amendPlaceholderFor(option.kind),
      );
      return renderPanelChoiceRowLines({ ...row, styledLabel: lead + field }, contentWidth);
    }

    if (option.segments !== undefined) {
      const color = selected ? Color.panelAccent : Color.text;
      return renderPanelChoiceRowLines(
        { ...row, styledLabel: styledSegments(option.segments, color) },
        contentWidth,
      );
    }
    return renderPanelChoiceRowLines({ ...row, singleLine: true }, contentWidth);
  }
}

function amendPlaceholderFor(kind: PermissionOptionKind): string {
  return kind === "deny"
    ? "and tell Otherside what to do differently"
    : "and tell Otherside what to do next";
}

/** The answers a note can ride on: the plain yes and the plain no. */
function isAmendable(option: PermissionOptionRow | undefined): boolean {
  return option?.kind === "allow" || option?.kind === "deny";
}

/** Label or question text in one color, with the parts it names set bold. */
function styledSegments(segments: readonly LabelSegment[], color: typeof Color.text): string {
  return segments
    .map((segment) =>
      renderTextWithStyles(segment.text, { color, ...(segment.bold ? { bold: true } : {}) }),
    )
    .join("");
}

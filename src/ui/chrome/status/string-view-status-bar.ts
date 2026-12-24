import {
  list as listBackgroundTasks,
  subscribe as subscribeBackgroundTasks,
} from "@/engine/background/tasks/background.ts";
import { appStore } from "@/store/app-store/index.ts";
import type { ExitChord } from "@/store/exit-hint/index.ts";
import { exitHintStore } from "@/store/exit-hint/index.ts";
import { overlayStore } from "@/store/overlay-stack/index.ts";
import { type PromptState, promptStore } from "@/store/prompt/index.ts";
import type {
  CaretPosition,
  StringComponent,
  StringViewContext,
} from "@/terminal-runtime/string-view/component.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { runningBackgroundLabel } from "@/ui/app/status-text.ts";
import { formatHint, HINT_JOINER, hintFor } from "@/ui/chrome/panel-hints.ts";
import { permissionChip } from "@/ui/chrome/status/bar-input.ts";
import {
  buildStatusBarRight,
  statusBarRefreshMs,
} from "@/ui/chrome/status/string-view-right-region.ts";
import { formatStatusRow, rightLaneBudget } from "@/ui/chrome/status/string-view-row.ts";
import { readStringViewBrokerState } from "@/ui/chrome/status/string-view-state.ts";
import { visiblePanelAgents } from "@/ui/chrome/string-view-running-agents.ts";
import { Color } from "@/ui/theme/theme.ts";

export const EXIT_HINTS: Readonly<Record<ExitChord, string>> = {
  "ctrl-c": "Press Ctrl-C again to exit",
  "ctrl-d": "Press Ctrl-D again to exit",
};
const PASTE_EXPAND_HINT = "paste again to expand";
const MODE_CYCLE_HINT = " (shift+tab to cycle)";

export class StringViewStatusBar implements StringComponent {
  private unsubs: (() => void)[] = [];
  private refreshTimer: ReturnType<typeof setInterval> | undefined;
  private refreshMs: number | null = null;
  private requestRender: (() => void) | undefined;
  private holdsCaret = false;

  mount(ctx: StringViewContext): void {
    this.unmount();
    this.requestRender = ctx.requestRender;
    const onChange = (): void => {
      this.syncRefreshTimer();
      ctx.requestRender();
    };
    this.unsubs = [
      appStore.subscribe(onChange),
      promptStore.subscribe(ctx.requestRender),
      exitHintStore.subscribe(ctx.requestRender),
      subscribeBackgroundTasks(ctx.requestRender),
    ];
    this.syncRefreshTimer();
    ctx.requestRender();
  }

  unmount(): void {
    this.clearRefreshTimer();
    for (const unsub of this.unsubs) unsub();
    this.unsubs = [];
    this.requestRender = undefined;
  }

  // The goal's pulsing colour lives on this row now, so this row owns its clock.
  private syncRefreshTimer(): void {
    const intervalMs = statusBarRefreshMs();
    if (intervalMs === this.refreshMs && this.refreshTimer !== undefined) return;
    this.clearRefreshTimer();
    const tick = this.requestRender;
    if (intervalMs === null || tick === undefined) return;
    this.refreshMs = intervalMs;
    this.refreshTimer = setInterval(tick, intervalMs);
    this.refreshTimer.unref?.();
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer !== undefined) clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
    this.refreshMs = null;
  }

  render(width: number): string[] {
    const rightBudget = rightLaneBudget(width);
    const right = buildStatusBarRight(appStore.getState(), rightBudget);
    const rightSegment =
      right.length > 0 && stringWidth(right) <= rightBudget + 2 ? right : undefined;

    // The twice-to-exit hint takes over the mode row while armed, so it replaces the
    // permission chip in place instead of pushing a transient extra row above it.
    // When an overlay is open its own footer shows the hint instead of duplicating it here.
    const exitHint = exitHintStore.getState();
    if (exitHint.armed && overlayStore.getState().openStack.length === 0) {
      this.holdsCaret = false;
      return [
        formatStatusRow(
          renderTextWithStyles(EXIT_HINTS[exitHint.chord], { color: Color.muted }),
          width,
          rightSegment,
        ),
      ];
    }
    const prompt = promptStore.getState();
    const view = appStore.getState().view;
    const pillLabel = shownStatusPill();
    this.holdsCaret = !view.panelFocused && view.bgPillFocused && pillLabel !== undefined;
    const content =
      promptLine(prompt) ??
      (view.panelFocused ? agentRowKeysLine(width) : standingContent(prompt.editorMode, pillLabel));
    return [formatStatusRow(content, width, rightSegment)];
  }

  /** The focused pill holds the real cursor, parked at the start of its row. */
  caret(): CaretPosition | null {
    return this.holdsCaret ? { row: 0, column: 0 } : null;
  }
}

/**
 * The background pill the row draws whenever the agent rows do not hold the cursor,
 * or undefined when it draws none: no shell or MCP call runs in the background, or the
 * prompt's own line owns the row. The pill is focusable exactly when this names it,
 * so the cursor can never land on a pill that is not on screen.
 */
export function shownStatusPill(): string | undefined {
  if (promptLine(promptStore.getState()) !== null) return undefined;
  return runningBackgroundLabel();
}

/**
 * The prompt's own transient line, which outranks the standing chips: it answers
 * the key just pressed, and it leaves on its own a moment later.
 */
function promptLine(prompt: PromptState): string | null {
  if (prompt.notice !== null) return renderTextWithStyles(prompt.notice, { color: Color.muted });
  if (prompt.pasteExpandHint) {
    return renderTextWithStyles(PASTE_EXPAND_HINT, { color: Color.muted, dim: true });
  }
  if (prompt.search !== null) {
    const label = prompt.search.failed ? "no matching prompt" : "search prompts";
    return (
      renderTextWithStyles(`${label} (${prompt.search.scope}): `, {
        color: Color.muted,
        dim: true,
      }) +
      renderTextWithStyles(prompt.search.query, { color: Color.muted }) +
      renderTextWithStyles(" ", { inverse: true })
    );
  }
  if (prompt.bashMode) {
    return renderTextWithStyles("! for shell mode · !& keeps it running after exit", {
      color: Color.bashMode,
    });
  }
  return null;
}

/**
 * The cursor is on the agent rows: the mode row's left side names what the keys do
 * there, in place of the permission chip; the right region stays. A settled row's x
 * closes, a live row's x stops — the hint says which. With a fleet worth stopping
 * (2+ live agents) and room to say so, the stop-all chord joins the hint.
 */
function agentRowKeysLine(width: number): string {
  const view = appStore.getState().view;
  const agents = visiblePanelAgents(listBackgroundTasks(), view.viewingAgentId ?? undefined);
  const focusedAgent = view.panelSelection >= 1 ? agents[view.panelSelection - 1] : undefined;
  const focusedSettled = focusedAgent !== undefined && focusedAgent.status !== "running";
  const runningAgents = agents.filter((task) => task.status === "running").length;
  const hints = [
    formatHint(hintFor("enterView")),
    formatHint(hintFor(focusedSettled ? "xClear" : "xStop")),
  ];
  if (runningAgents >= 2 && width >= 90) hints.push(formatHint(hintFor("stopAllAgents")));
  return renderTextWithStyles(hints.join(HINT_JOINER), { color: Color.muted });
}

/**
 * The row when nothing transient has taken it over: the editor mode being typed
 * in, then the permission mode the session is in, with the background pill as its
 * tail, or the pill alone in the default mode, which has no chip. Every branch above
 * replaces the row outright, which is what keeps the announcement off a search or an
 * exit warning — those own the line while they are up.
 */
function standingContent(announcement: string | null, pillLabel: string | undefined): string {
  const segments: string[] = [];
  if (announcement !== null) segments.push(muted(announcement));
  const chip = permissionChip(readStringViewBrokerState());
  if (chip !== null) {
    segments.push(
      renderTextWithStyles(`${chip.symbol} `, { color: chip.color, bold: true }) +
        renderTextWithStyles(chip.text, { color: chip.color, bold: true }) +
        chipTail(announcement !== null, pillLabel),
    );
  } else if (pillLabel !== undefined) {
    segments.push(styledPill(pillLabel));
  }
  return segments.join(" ");
}

/**
 * What trails the permission chip. A background shell or MCP call is live state and
 * always says so; the chord that cycles the mode is teaching material, so it gives
 * way to the pill, and to an editor mode sharing the row, rather than letting the
 * row's own clipping decide which is lost.
 */
function chipTail(announced: boolean, pillLabel: string | undefined): string {
  if (pillLabel === undefined) return announced ? "" : muted(MODE_CYCLE_HINT);
  return muted(HINT_JOINER) + styledPill(pillLabel);
}

function muted(text: string): string {
  return renderTextWithStyles(text, { color: Color.muted });
}

function styledPill(label: string): string {
  return renderTextWithStyles(label, {
    color: Color.panelAccent,
    inverse: appStore.getState().view.bgPillFocused,
  });
}

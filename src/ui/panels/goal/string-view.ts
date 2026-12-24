import { getActiveSessionId } from "@/engine/background/tasks/output-files.ts";
import { formatGoalDuration, goalVerdictStats } from "@/engine/queue/runtime/goal-verdict.ts";
import { lastCheckSummary } from "@/engine/queue/runtime.ts";
import { type ActiveGoal, getActiveGoal } from "@/engine/queue/state.ts";
import { sessionOutputTokens } from "@/engine/session/usage/output-tokens.ts";
import { formatTokens } from "@/kernel/std/text/format.ts";
import { pluralize } from "@/kernel/std/text/pluralize.ts";
import type { GoalVerdict } from "@/kernel/std/types/goal-verdict.ts";
import { getTranscriptEntries } from "@/store/transcript/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { hintFor, hintPair } from "@/ui/chrome/panel-hints.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  footerPanelScrollState,
  panelContentWidth,
  renderFooterPanel,
  scrollKeyAction,
} from "@/ui/chrome/string-view-panel.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

const TICK_MS = 1_000;

/**
 * `/goal` with no condition: where the session's goal stands. An active goal
 * shows how long it has run, the verdicts it reached, what it has spent and its
 * latest check; with none active, the last goal the conversation achieved; else
 * how to set one. The readout ticks every second while a goal runs.
 */
class GoalPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private ticker: ReturnType<typeof setInterval> | undefined;
  private scrollOffset = 0;
  private maxScrollOffset = 0;
  private scrollPageSize = 1;

  constructor(private readonly close: () => void) {}

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    this.ticker = setInterval(() => {
      if (activeGoal() !== undefined) this.ctx?.requestRender();
    }, TICK_MS);
    ctx.requestRender();
  }

  unmount(): void {
    clearInterval(this.ticker);
    this.ticker = undefined;
    this.ctx = undefined;
  }

  render(width: number): string[] {
    const maxRows = this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
    const spec: FooterPanelSpec = {
      ...goalPanelSpec(width, maxRows),
      scrollOffset: this.scrollOffset,
    };
    const scroll = footerPanelScrollState(spec, width);
    this.scrollOffset = scroll.offset;
    this.maxScrollOffset = scroll.maxOffset;
    this.scrollPageSize = scroll.pageSize;
    spec.scrollOffset = this.scrollOffset;
    return renderFooterPanel(spec, width);
  }

  handleKey(key: KeyEventData): void {
    if (key.name === "escape") {
      this.close();
      return;
    }
    const next = scrollKeyAction(key, {
      offset: this.scrollOffset,
      maxOffset: this.maxScrollOffset,
      pageSize: this.scrollPageSize,
    });
    if (next !== undefined && next !== this.scrollOffset) {
      this.scrollOffset = next;
      this.ctx?.requestRender();
    }
  }
}

function activeGoal(): ActiveGoal | undefined {
  const sessionId = getActiveSessionId();
  return sessionId === null ? undefined : getActiveGoal(sessionId);
}

function goalPanelSpec(width: number, maxRows: number): FooterPanelSpec {
  const goal = activeGoal();
  if (goal !== undefined) return activeGoalSpec(goal, width, maxRows);
  const achieved = lastAchievedGoal();
  if (achieved !== undefined) return achievedGoalSpec(achieved, width, maxRows);
  return {
    title: "Goal",
    maxRows,
    body: [muted("No goal set"), muted("/goal <condition> to set one")],
    footerHints: [hintPair(hintFor("dismiss"))],
  };
}

function activeGoalSpec(goal: ActiveGoal, width: number, maxRows: number): FooterPanelSpec {
  const body = [muted(activeGoalMetrics(goal, Date.now())), ""];
  body.push(...labelRows("Goal", goal.condition, width));
  if (goal.lastReason) {
    body.push(...labelRows("Last check", lastCheckSummary(goal.lastReason), width));
  }
  return {
    title: `${Glyph.bullseye} Goal active`,
    flushTop: true,
    maxRows,
    body,
    footerHints: [["/goal clear", "to stop early"], hintPair(hintFor("dismiss"))],
  };
}

/** `running 4s · 9 turns · 234 tokens` — turns only once a check has reached a verdict. */
export function activeGoalMetrics(goal: ActiveGoal, now: number): string {
  const metrics = [`running ${formatGoalDuration(now - goal.setAt)}`];
  if (goal.iterations > 0) metrics.push(`${goal.iterations} ${pluralize(goal.iterations, "turn")}`);
  metrics.push(`${formatTokens(goalTokens(goal))} tokens`);
  return metrics.join(" · ");
}

function goalTokens(goal: ActiveGoal): number {
  const sessionId = getActiveSessionId();
  if (sessionId === null) return 0;
  return Math.max(0, sessionOutputTokens(sessionId) - goal.tokensAtStart);
}

function achievedGoalSpec(achieved: GoalVerdict, width: number, maxRows: number): FooterPanelSpec {
  return {
    title: `${Glyph.check} Goal achieved`,
    accent: Color.success,
    flushTop: true,
    maxRows,
    body: [
      muted(goalVerdictStats(achieved) ?? ""),
      "",
      ...labelRows("Goal", achieved.condition, width),
    ],
    footerHints: [["/goal <condition>", "to set another"], hintPair(hintFor("dismiss"))],
  };
}

/** The last goal the conversation on screen achieved, as its row reported it. */
function lastAchievedGoal(): GoalVerdict | undefined {
  return getTranscriptEntries().findLast((entry) => entry.goalVerdict?.outcome === "met")
    ?.goalVerdict;
}

/** `Label: value`, the value wrapping under itself rather than under the label. */
function labelRows(label: string, value: string, width: number): string[] {
  const head = `${label}: `;
  const headWidth = stringWidth(head);
  const valueWidth = Math.max(1, panelContentWidth(width) - headWidth);
  const rows = wrapProse(renderTextWithStyles(value, { color: Color.text }), valueWidth);
  const hanging = " ".repeat(headWidth);
  return rows.map((row, index) => `${index === 0 ? muted(head) : hanging}${row}`);
}

function muted(text: string): string {
  return renderTextWithStyles(text, { color: Color.muted });
}

export function createGoalPanel(close: () => void): StringViewPanel {
  return new GoalPanel(close);
}

import { isAwaitingDecision } from "@/kernel/channels/awaiting-decision.ts";
import { formatTokens } from "@/kernel/std/text/format.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";
import { appStore } from "@/store/app-store/index.ts";
import type { RetryStatusLine } from "@/store/app-store/slices/view.ts";
import { voiceConversationStore } from "@/store/voice-conversation/index.ts";
import type {
  StringComponent,
  StringViewContext,
} from "@/terminal-runtime/string-view/component.js";
import { cellClip } from "@/terminal-runtime/text/cell-clip.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { splitByColumnWidth } from "@/terminal-runtime/text/column-chunks.js";
import {
  threadBroker,
  threadOutputTokens,
  viewedAgentId,
  viewedProgress,
  viewedThreadBusy,
} from "@/ui/app/viewed-thread.ts";
import { anyFrameClientAnimating } from "@/ui/chrome/progress/frame-clients.ts";
import {
  compactProgressBarParts,
  compactProgressRatio,
  formatElapsed,
  monotonicRatio,
  reasoningGlowColor,
  shimmerSegments,
  spinnerFrame,
  tipAt,
} from "@/ui/chrome/progress/index.ts";
import { LiveTokenFigure } from "@/ui/chrome/progress/live-token-figure.ts";
import { FALLBACK_TERMINAL_ROWS } from "@/ui/chrome/string-view-panel.ts";
import { voiceTalkCard } from "@/ui/chrome/voice-talk.ts";
import { Color, Glyph, GUTTER_CONT, GUTTER_HEAD } from "@/ui/theme/theme.ts";
import { wrapOutputRows } from "@/ui/transcript/presentation.ts";
import { RATE_LIMIT_PATTERN } from "@/ui/transcript/stream/retry.ts";

const FRAME_MS = 120;
const COMPACTING_VERB = "Compacting conversation";
/** What live reasoning shrinks to when its effort-suffixed label does not fit. */
const REASONING_LABEL = "reasoning";

/** What the progress rows hold for the thread in view. */
type ProgressPhase = "idle" | "awaiting" | "retrying" | "working";

function progressPhase(): ProgressPhase {
  const thread = viewedProgress();
  if (!thread.busy) return "idle";
  // The turn waits on the user's answer, so nothing is working to animate.
  if (isAwaitingDecision()) return "awaiting";
  // A retry belongs to the leader's request; an open agent reports its own work.
  if (appStore.getState().view.retryStatus && thread.agent === null) return "retrying";
  return "working";
}

/** Whether a working turn's spinner row is on screen, with the detail rows under it. */
export function turnDetailShowing(): boolean {
  return progressPhase() === "working";
}

export class StringViewProgress implements StringComponent {
  private ctx: StringViewContext | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private viewUnsub: (() => void) | undefined;
  private viewedAgent: string | null = null;
  private displayedCompactRatio = 0;
  private compactStartedAt: number | null = null;
  private readonly tokenFigure = new LiveTokenFigure();
  private turnTip: { index: number; text: string } | undefined;

  mount(ctx: StringViewContext): void {
    this.unmount();
    this.ctx = ctx;
    this.viewedAgent = viewedAgentId();
    this.viewUnsub = appStore.subscribe(() => {
      const agent = viewedAgentId();
      if (agent === this.viewedAgent) return;
      this.viewedAgent = agent;
      ctx.requestRender();
    });
    // The frame clock answers for whichever thread the document in view belongs
    // to: an open agent's live turn animates the spinner exactly like the
    // leader's own, main generator idle or not. Registered frame clients (a busy
    // panel's spinner) ride the same clock.
    this.timer = setInterval(() => {
      if ((viewedThreadBusy() && !isAwaitingDecision()) || anyFrameClientAnimating()) {
        ctx.requestRender();
      }
    }, FRAME_MS);
  }

  unmount(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.viewUnsub?.();
    this.viewUnsub = undefined;
    this.ctx = undefined;
  }

  render(width: number): string[] {
    const now = Date.now();
    const phase = progressPhase();
    if (phase === "idle") {
      this.displayedCompactRatio = 0;
      this.compactStartedAt = null;
      this.tokenFigure.reset();
      return [];
    }
    if (phase === "awaiting") return [];
    const thread = viewedProgress(now);
    const view = appStore.getState().view;
    if (phase === "retrying" && view.retryStatus) {
      return retryProgressRows(view.retryStatus, width, now);
    }
    // Rolled per turn; a provider's reasoning titles replace it while they stream.
    const compacting = thread.agent === null && view.turnVerb === COMPACTING_VERB;
    const verb = compacting ? COMPACTING_VERB : (thread.verb ?? (view.turnVerb || "Thinking"));
    const startedAt = thread.startedAt ?? now;
    const outputTokens = threadOutputTokens(thread.agent);
    const shownTokens = this.tokenFigure.read(outputTokens, thread.agent?.id ?? null, now);
    const tokenPart =
      shownTokens > 0 && !compacting
        ? ` · ${thread.spinnerMode === "requesting" ? Glyph.arrowUp : Glyph.arrowDown} ${formatTokens(shownTokens)} tokens`
        : "";
    const reasoningLive = !compacting && thread.thinkingStatus === "thinking";
    const effort = reasoningLive ? threadBroker(thread.agent).effort : null;
    const fullThinkingPart = compacting ? "" : formatThinkingStatus(thread.thinkingStatus, effort);
    const elapsedPart = formatElapsed(now - startedAt);
    const frameGlyph = spinnerFrame(now);
    const readout = (part: string) => statusReadout(`${elapsedPart}${tokenPart}`, part);
    // When the suffixed label overflows the row, the bare label still earns
    // its slot before the readout drops it entirely.
    const thinkingFallbacks = reasoningLive
      ? [fullThinkingPart, REASONING_LABEL]
      : [fullThinkingPart];
    const thinkingPart =
      thinkingFallbacks.find(
        (part) => stringWidth(`${frameGlyph} ${verb}… ${readout(part)}`) <= width,
      ) ?? "";
    // A reasoning title longer than the room the readout leaves gives up its tail.
    const shownVerb = verbWithin(
      verb,
      width - stringWidth(`${frameGlyph} … ${readout(thinkingPart)}`),
    );
    const { before, shimmer, after } = shimmerSegments(shownVerb, now);
    const statusHead = `(${elapsedPart}${tokenPart}${thinkingPart ? " · " : ""}`;
    const glowElapsed = now - (thread.agent?.thinkingStartedAt ?? startedAt);
    const statusRendered = reasoningLive
      ? renderTextWithStyles(statusHead, { color: Color.muted }) +
        renderTextWithStyles(thinkingPart, { color: reasoningGlowColor(glowElapsed) }) +
        renderTextWithStyles(")", { color: Color.muted })
      : renderTextWithStyles(`${statusHead}${thinkingPart})`, { color: Color.muted });
    // The spinner is one row. A readout wider than the terminal on its own is cut
    // here rather than left to soft-wrap onto a row the frame never counted.
    const line = cellClip(
      `${renderTextWithStyles(frameGlyph, { color: Color.primary, bold: true })} ` +
        renderTextWithStyles(before, { color: Color.primary }) +
        renderTextWithStyles(shimmer, { color: Color.primaryGlow, bold: true }) +
        renderTextWithStyles(after, { color: Color.primary }) +
        renderTextWithStyles("… ", { color: Color.primary }) +
        statusRendered,
      width,
    );
    const detailRows = this.detailRows(view.turnTipIndex ?? 0, width);
    const rows = compacting ? ["", line] : [line];
    if (compacting) {
      rows.push(this.compactBarRow(startedAt, now));
    } else {
      this.displayedCompactRatio = 0;
      this.compactStartedAt = null;
    }
    // A blank tail keeps the thinking/tip block off the promptbar below it.
    rows.push(...detailRows, "");
    return rows;
  }

  /** A call's card hangs from the spinner in the tip's place; without talk the tip stays. */
  private detailRows(tipIndex: number, width: number): string[] {
    const card = voiceTalkCard(
      voiceConversationStore.getState(),
      width,
      this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS,
      "gutter",
    );
    return card.length > 0 ? card : tipRows(this.tipFor(tipIndex), width);
  }

  /** A turn's tip is drawn on every frame but chosen once, from the commands as the turn found them. */
  private tipFor(index: number): string {
    if (this.turnTip?.index !== index) this.turnTip = { index, text: tipAt(index) };
    return this.turnTip.text;
  }

  private compactBarRow(startedAt: number, now: number): string {
    if (this.compactStartedAt !== startedAt) {
      this.compactStartedAt = startedAt;
      this.displayedCompactRatio = 0;
    }
    const rawRatio = compactProgressRatio(now - startedAt);
    this.displayedCompactRatio = monotonicRatio(this.displayedCompactRatio, rawRatio);
    const parts = compactProgressBarParts(this.displayedCompactRatio);
    return (
      "  " +
      renderTextWithStyles(parts.filled, { color: Color.text }) +
      renderTextWithStyles(parts.empty, { color: Color.text, dim: true }) +
      renderTextWithStyles(` ${parts.percentLabel}`, { color: Color.muted })
    );
  }
}

export function retryProgressRows(status: RetryStatusLine, width: number, now: number): string[] {
  const remainingSeconds = Math.max(
    0,
    Math.ceil((status.startedAt + status.delayMs - now) / 1_000),
  );
  const maxRetries = Math.max(1, status.maxAttempts - 1);
  const message = status.message?.trim() || retryMessage(status.reason);
  const detail = typeof status.status === "number" ? `${status.status} ${message}` : message;
  const headline = status.attempt >= Math.min(3, maxRetries) ? detail : "API error";
  const suffix =
    renderTextWithStyles(" · ", { color: Color.muted }) +
    retryWaitLabel(remainingSeconds, now) +
    renderTextWithStyles(` · attempt ${status.attempt}/${maxRetries}`, { color: Color.muted });
  const headlineWidth = Math.max(1, width - 2 - stringWidth(suffix));
  return [
    cellClip(
      renderTextWithStyles(`${spinnerFrame(now)} ${cellClip(headline, headlineWidth)}`, {
        color: Color.error,
      }) + suffix,
      Math.max(1, width),
    ),
    "",
  ];
}

function retryWaitLabel(remainingSeconds: number, now: number): string {
  if (remainingSeconds > 0)
    return renderTextWithStyles(`Retrying in ${remainingSeconds}s`, { color: Color.muted });
  const { before, shimmer, after } = shimmerSegments("Retrying…", now);
  return (
    renderTextWithStyles(before, { color: Color.muted }) +
    renderTextWithStyles(shimmer, { color: Color.primaryGlow, bold: true }) +
    renderTextWithStyles(after, { color: Color.muted })
  );
}

function retryMessage(reason: string): string {
  if (RATE_LIMIT_PATTERN.test(reason)) return "Rate limited";
  return reason.replace(/^HTTP \d+[^:]*:\s*/, "").slice(0, 200);
}

/** The spinner's parenthesized readout: counters first, then the thinking state. */
function statusReadout(counters: string, thinkingPart: string): string {
  if (thinkingPart.length === 0) return `(${counters})`;
  return `(${counters} · ${thinkingPart})`;
}

/** The head of `verb` that fits `columns` cells; the ellipsis the row puts after it marks the cut. */
function verbWithin(verb: string, columns: number): string {
  if (stringWidth(verb) <= columns) return verb;
  if (columns <= 0) return "";
  return (splitByColumnWidth(verb, columns)[0]?.text ?? "").trimEnd();
}

export function formatThinkingStatus(
  status: "thinking" | number | null,
  effort: EffortLevel | null,
): string {
  if (status === "thinking") {
    return effort === null ? "reasoning with megabrain power" : `reasoning with ${effort} effort`;
  }
  if (typeof status === "number") return `reasoned for ${Math.max(1, Math.round(status / 1_000))}s`;
  return "";
}

function tipRows(tip: string, width: number): string[] {
  if (tip.length === 0) return [];
  return gutterWrappedRows(
    renderTextWithStyles(`Tip: ${tip}`, { color: Color.muted }),
    width,
    true,
  );
}

function gutterWrappedRows(text: string, width: number, head: boolean): string[] {
  const bodyWidth = Math.max(1, width - stringWidth(GUTTER_CONT));
  return gutterRows(wrapOutputRows(text, bodyWidth), head);
}

function gutterRows(rows: readonly string[], head: boolean): string[] {
  return rows.map((row, index) => {
    const gutter = head && index === 0 ? GUTTER_HEAD : GUTTER_CONT;
    return renderTextWithStyles(gutter, { color: Color.muted }) + row;
  });
}

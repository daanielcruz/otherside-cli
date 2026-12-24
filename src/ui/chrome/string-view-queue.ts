import { isLocalCommandInput } from "@/commands/dispatch.ts";
import { subscribeAgentSteers } from "@/engine/background/subagents/fork/steering.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { promptInputModeOf, stripBashPrefix } from "@/engine/queue/turn/bash-input.ts";
import { spokenRowText } from "@/engine/voice/voice-chat.ts";
import { pluralize } from "@/kernel/std/text/pluralize.ts";
import { appStore } from "@/store/app-store/index.ts";
import { type QueuedMessage, queueStore } from "@/store/queue-store/index.ts";
import type {
  StringComponent,
  StringViewContext,
} from "@/terminal-runtime/string-view/component.js";
import { canDistinguishModifiedReturn } from "@/terminal-runtime/terminal/capability-policy.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { viewedQueue } from "@/ui/app/viewed-thread.ts";
import { chordSteps } from "@/ui/keys/chord.ts";
import { chordsFor } from "@/ui/keys/resolver.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";
import { entryLines } from "@/ui/transcript/entry-lines.ts";
import { truncateToWidth } from "@/ui/transcript/tool-render/format.ts";

const HINT_INDENT = "  ";

/**
 * What the prompt will send next, between the conversation and the progress rows.
 * Each queued prompt reads as the row it becomes once sent (a user message, a `!`
 * line for a shell command). Agent messages waiting for delivery collapse into one
 * count after the prompts; each shows in full once it reaches the transcript. A
 * blank row separates entries and one closes the preview.
 */
export class StringViewQueue implements StringComponent {
  private readonly unsubs: (() => void)[] = [];
  /** The queue the prompts below were read from; the store replaces it on every change. */
  private promptsOf: readonly QueuedMessage[] | null = null;
  private prompts: readonly QueuedMessage[] = [];

  mount(ctx: StringViewContext): void {
    this.unmount();
    // The region answers for whichever thread is on screen, so it repaints on
    // the leader's queue, on an open agent's steer queue, and on the surface
    // switch itself.
    this.unsubs.push(
      queueStore.subscribe(ctx.requestRender),
      appStore.subscribe(ctx.requestRender),
      subscribeAgentSteers(ctx.requestRender),
      emitQueue.subscribe(ctx.requestRender),
    );
  }

  unmount(): void {
    for (const unsub of this.unsubs.splice(0)) unsub();
  }

  render(width: number): string[] {
    // The preview belongs to the thread on screen: the leader's queued turn
    // input, or an open agent's pending steers until its turn drains them.
    const { queued, waitingAgentMessages, isBusyLeader } = viewedQueue();
    if (queued.length === 0 && waitingAgentMessages === 0) return [];
    const columns = Math.max(1, Math.floor(width));
    const prompts = isBusyLeader ? this.queuedPrompts(queued) : [];
    const hint = sendNowHint(prompts);
    const hintId = prompts.at(-1)?.id;
    const entries = [
      ...queued.map((message) => [
        ...previewRows(message, columns),
        ...(hint !== null && message.id === hintId ? [hint] : []),
      ]),
      ...(waitingAgentMessages > 0
        ? [[agentMessagesWaitingRow(waitingAgentMessages, columns)]]
        : []),
    ];
    const rows = entries.flatMap((entry, index) => [...(index > 0 ? [""] : []), ...entry]);
    return [...rows, ""];
  }

  /** The leader's queued plain prompts, read again only when the queue changed. */
  private queuedPrompts(messages: readonly QueuedMessage[]): readonly QueuedMessage[] {
    if (messages !== this.promptsOf) {
      this.promptsOf = messages;
      this.prompts = messages.filter(
        (message) => message.spoken !== undefined || !isLocalCommandInput(message.expanded),
      );
    }
    return this.prompts;
  }
}

/**
 * The key that sends the queue now, under the preview while it can: a leader turn
 * runs and a queued prompt has its screening answer. Prefer the last binding,
 * avoiding modified Return and command chords when the terminal cannot distinguish them.
 */
function sendNowHint(prompts: readonly QueuedMessage[]): string | null {
  if (prompts.length === 0) return null;
  if (prompts.some((message) => message.screening?.state === "pending")) return null;
  const chords = chordsFor("prompt:sendNow", "prompt");
  const chord =
    (canDistinguishModifiedReturn()
      ? undefined
      : chords.findLast((bound) => !needsExtendedInput(bound))) ?? chords.at(-1);
  if (chord === undefined) return null;
  const label = chord.replace(/\breturn\b/g, "enter");
  return `${HINT_INDENT}${renderTextWithStyles(`${label} to send now`, { color: Color.muted, dim: true })}`;
}

function needsExtendedInput(chord: string): boolean {
  return chordSteps(chord).some((step) => {
    const parts = step.split("+");
    return (
      parts.includes("cmd") ||
      (parts.at(-1) === "return" && (parts.includes("ctrl") || parts.includes("shift")))
    );
  });
}

/** One muted row counting the agent messages still waiting, never who sent them or what they say. */
function agentMessagesWaitingRow(count: number, columns: number): string {
  const text = `${Glyph.chevronThin}${count} ${pluralize(count, "agent message")} waiting`;
  return renderTextWithStyles(truncateToWidth(text, columns), { color: Color.muted });
}

function previewRows(message: QueuedMessage, columns: number): string[] {
  const text = message.expanded || message.text;
  if (message.spoken !== undefined) {
    return entryLines({ kind: "user", text: spokenRowText(text) }, columns);
  }
  if (promptInputModeOf(text) === "bash") {
    return entryLines(
      { kind: "bash_input", text: stripBashPrefix(text), payload: null, status: "ok" },
      columns,
    );
  }
  return entryLines({ kind: "user", text }, columns);
}

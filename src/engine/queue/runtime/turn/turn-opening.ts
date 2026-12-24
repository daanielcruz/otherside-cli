import { dequeue } from "@/engine/agents/inbox.ts";
import { isWorkflowEnabled } from "@/engine/background/workflows/runtime/gate.ts";
import { hasPreTurnMetaToOpenTurn, takePreTurnMetaEntries } from "@/engine/queue/meta-messages.ts";
import {
  nextUltracodeReminder,
  ULTRACODE_ENTER_FULL,
  ULTRACODE_ENTER_SPARSE,
  ULTRACODE_EXIT,
} from "@/engine/queue/runtime/markers.ts";
import {
  type MemoryRecallPrefetch,
  startMemoryRecallPrefetch,
} from "@/engine/queue/runtime/prefetch.ts";
import { makeRequestContext } from "@/engine/queue/runtime/request-context.ts";
import { appendRecord, appendRecords, nowIso } from "@/engine/session/index.ts";
import { metaEntryMessages, metaEntryRecords } from "@/engine/session/meta-message.ts";
import { outputStyleTurnReminder } from "@/harness/routines/output-styles/built-in.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import type { TurnDirective, TurnLoopHost } from "./types.ts";

/**
 * A reminder the opening adds after the prompt. A "submission" reminder only
 * restates the prompt, so it leaves with the prompt when that is revoked; a
 * "conversation" reminder reports a change already recorded elsewhere (mode marker,
 * board state), which is not repeated and must outlive the prompt.
 */
interface TurnReminder {
  text: string;
  scope: "submission" | "conversation";
}

export interface TurnOpening {
  /** The turn may use workflows whatever the saved preference: its command asked for one. */
  workflowRequested: boolean;
  /** False when the turn has nothing to send and the loop should return idle. */
  proceed: boolean;
  hasUserInput: boolean;
  memoryRecall: MemoryRecallPrefetch | undefined;
  turnState: ReturnType<TurnLoopHost["deps"]["broker"]["read"]>;
}

/**
 * Assembles the turn's opening user message: inbox and pending injections, the
 * typed prompt (or the queued batch sent as one), ultracode reminders,
 * and the memory-recall prefetch keyed off the prompt text. Pushes everything
 * onto the session and reports whether the turn owes the model a response.
 */
export function openTurnPrompt(input: {
  host: TurnLoopHost;
  userInput: string | ContentBlock[];
  directive: TurnDirective | undefined;
  turnStartPushedMessages: boolean;
  abortSignal: AbortSignal;
}): TurnOpening {
  const { host, userInput, directive, turnStartPushedMessages } = input;
  drainInbox(host);
  const pendingInjections = host.injections.drain();
  const turnState = host.deps.broker.read();
  const rawInput: ContentBlock[] =
    typeof userInput === "string"
      ? userInput.length > 0
        ? [{ type: "text", text: userInput }]
        : []
      : userInput;
  const inputBlocks: ContentBlock[] = rawInput.filter(
    (b) => b.type !== "text" || b.text.length > 0,
  );
  const workflowRequested = inputBlocks.length > 0 && directive?.workflowRequested === true;
  const reminders: TurnReminder[] = [];
  if (inputBlocks.length > 0) {
    const ultracodeActive = turnState.ultracode === true && isWorkflowEnabled(host.deps.config);
    const { reminder, enterRecord, exitRecord } = nextUltracodeReminder(
      host.deps.session.records,
      ultracodeActive,
    );
    if (reminder.kind === "enter") {
      reminders.push({
        text: reminder.reminderType === "full" ? ULTRACODE_ENTER_FULL : ULTRACODE_ENTER_SPARSE,
        scope: "conversation",
      });
      if (enterRecord) appendRecord(host.deps.session, enterRecord).catch(() => {});
    } else if (reminder.kind === "exit") {
      reminders.push({ text: ULTRACODE_EXIT, scope: "conversation" });
      if (exitRecord) appendRecord(host.deps.session, exitRecord).catch(() => {});
    }
  }
  // The active style restates itself on every typed turn; built-ins only.
  if (inputBlocks.length > 0) {
    const styleReminder = outputStyleTurnReminder(host.deps.config.outputStyle);
    if (styleReminder !== null) reminders.push({ text: styleReminder, scope: "submission" });
  }
  // turn-start drain (urgent_output, deferred_output via emit-queue) was already
  // pushed to session.messages by the caller; if it landed, we MUST keep going
  // even when the opening adds nothing — the LLM has new content to respond to.
  // Without this, an auto-resume on workflow completion no-ops and the user has
  // to type to wake the loop.
  const priorMessages = host.deps.session.messages;
  const lastPriorMessage = priorMessages[priorMessages.length - 1];
  const owesAssistantResponse = lastPriorMessage?.role === "user";
  const hasPreTurnMeta = hasPreTurnMetaToOpenTurn(host.deps.session.id);
  const opensWithContent = pendingInjections.length > 0 || inputBlocks.length > 0 || hasPreTurnMeta;
  if (!opensWithContent && !turnStartPushedMessages && !owesAssistantResponse) {
    return {
      proceed: false,
      hasUserInput: false,
      memoryRecall: undefined,
      turnState,
      workflowRequested,
    };
  }
  const submissionId = host.deps.session.pendingUserSubmissionId;
  host.deps.session.pendingUserSubmissionId = null;
  const submissionIdentity = submissionId ? { id: submissionId } : {};
  // Injections were already taken off their queue, so they never carry the
  // submission identity: revoking an unanswered prompt must not take them along.
  if (pendingInjections.length > 0) {
    host.deps.session.messages.push({
      role: "user",
      content: [{ type: "text", text: pendingInjections.join("\n\n") }],
    });
  }
  const preTurnMeta = takePreTurnMetaEntries(host.deps.session.id);
  if (preTurnMeta.length > 0) {
    host.deps.session.messages.push(
      ...metaEntryMessages(preTurnMeta.map((pending) => pending.entry)),
    );
    const unrecorded = preTurnMeta
      .filter((pending) => !pending.recorded)
      .map((pending) => pending.entry);
    if (unrecorded.length > 0) {
      const records = metaEntryRecords(unrecorded, nowIso(), {
        provider: turnState.provider,
        model: turnState.model,
        permissionMode: turnState.permissionMode,
      });
      appendRecords(host.deps.session, records).catch(() => {});
    }
  }
  if (inputBlocks.length > 0) {
    host.deps.session.messages.push({ role: "user", content: inputBlocks, ...submissionIdentity });
  }
  for (const { text, scope } of reminders) {
    host.deps.session.messages.push({
      role: "user",
      content: [{ type: "text", text: `<system-reminder>\n${text}\n</system-reminder>` }],
      ...(scope === "submission" ? submissionIdentity : {}),
    });
  }
  let memoryRecall: MemoryRecallPrefetch | undefined;
  if (inputBlocks.length > 0) {
    const promptText = inputBlocks
      .map((b) => (b.type === "text" ? b.text : ""))
      .filter((t) => t.length > 0)
      .join("\n");
    memoryRecall = startMemoryRecallPrefetch({
      prompt: promptText,
      cwd: host.deps.session.cwd,
      sessionId: host.deps.session.id,
      config: host.deps.config,
      makeCtx: () =>
        makeRequestContext(host.deps, host.currentTurnId ?? undefined, host.currentPromptPosition),
      parentSignal: input.abortSignal,
    });
  }
  return {
    proceed: true,
    hasUserInput: inputBlocks.length > 0,
    memoryRecall,
    turnState,
    workflowRequested,
  };
}

function drainInbox(host: TurnLoopHost): void {
  while (true) {
    const msg = dequeue(host.deps.session.id);
    if (!msg) break;
    const replyTag = msg.replyTo ? ` (reply to ${msg.replyTo})` : "";
    host.injections.push(`[inbox from ${msg.from ?? "unknown"}${replyTag}]\n${msg.message}`);
  }
}

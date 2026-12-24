import { sessionSignInStop } from "@/engine/accounts/session-sign-in.ts";
import { backgroundMovableCalls } from "@/engine/background/tasks/background-controllers.ts";
import { setTaskOutputSession } from "@/engine/background/tasks/output-files.ts";
import { loadCorpus } from "@/engine/corpus.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import {
  hasBlockingSessionTask,
  waitForSessionTaskChange,
} from "@/engine/queue/runtime/background-completion.ts";
import { computeInterruptionResult } from "@/engine/queue/runtime/cancellation.ts";
import { createSendNow } from "@/engine/queue/runtime/turn/send-now.ts";
import { turnNotice } from "@/engine/queue/runtime/turn-notice.ts";
import { appendRecord } from "@/engine/session/append.ts";
import { restoreDiscoveredToolsFromRecords } from "@/engine/session/discovered-tools-restore.ts";
import { markLastClient, restampLastClient } from "@/engine/session/last-client.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { restoreReadStateFromRecords } from "@/engine/session/read-state-restore.ts";
import { nowIso } from "@/engine/session/record/schema.ts";
import { updateSessionStatus } from "@/engine/session/registry.ts";
import { letGoOfRemovedSignIns } from "@/engine/session/released-sign-ins.ts";
import { latestContextUsageSnapshotFromSessionRecords } from "@/engine/session/state.ts";
import { restampSessionTitles } from "@/engine/session/title/store.ts";
import { totalTokenTotals } from "@/engine/session/usage/provider.ts";
import { readResetStatusAtStop } from "@/engine/session/usage/resets.ts";
import { interruptedWaitText, takeInterruptedWait } from "@/engine/transport/waiting.ts";
import { withHookContext } from "@/harness/reminders/prompt-submit-context.ts";
import { initScratchpadDir } from "@/harness/routines/scratchpad.ts";
import { peek as peekPermission } from "@/kernel/channels/permission.ts";
import { setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import type { ContentBlock, MessageUsageSnapshot } from "@/kernel/std/types/message.ts";
import {
  type AssistantTextRun,
  appendAssistantTextRun,
  persistedTextRuns,
} from "@/kernel/std/types/message.ts";
import type { PromptContent } from "@/modes/acp/protocol/schema.ts";
import type {
  ProtocolClient,
  ProtocolObject,
  ProtocolVersion,
} from "@/modes/acp/protocol/types.ts";
import { activateSessionMcp } from "@/modes/acp/session/mcp.ts";
import { titleSession } from "@/modes/acp/session/title.ts";
import type { OpenSession } from "@/modes/acp/session/types.ts";
import { promptBlocks, recordedText } from "./content.ts";
import { servePermissions } from "./permissions.ts";
import { type ScreenedPrompt, SessionPromptHooks } from "./prompt-hooks.ts";
import { serveQuestions } from "./questions.ts";
import {
  QUOTA_STOP,
  type QuotaStop,
  quotaStopOf,
  SIGN_IN_STOP,
  signInStopOf,
} from "./quota-stop.ts";
import { ConversationRecords } from "./records.ts";
import { TurnSteering } from "./steering.ts";
import { INTERRUPTED_WAIT_META, type TurnResult } from "./types.ts";
import { stopReason, TurnUpdates } from "./updates.ts";

function emptyUsage(): MessageUsageSnapshot {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  };
}

export class SessionTurn {
  readonly controller = new AbortController();
  private readonly completion = Promise.withResolvers<TurnResult>();
  readonly done = this.completion.promise;
  private started = false;
  readonly steering: TurnSteering;
  private readonly hooks: SessionPromptHooks;
  private readonly updates: TurnUpdates;
  /** Engine rounds started so far; the running one is the send-now generation. */
  private rounds = 0;
  private roundRunning = false;
  /** Sending now ended the round to take the steers in; the turn goes on. */
  private cutForSteers = false;
  /** Sends the waiting steers now; false while no round runs to send into. */
  readonly sendNow: () => boolean;

  constructor(
    readonly opened: OpenSession,
    private readonly options: {
      client: ProtocolClient;
      version: ProtocolVersion;
      questionsAvailable: boolean;
      /** The client asked for sessions to be named after their first prompt. */
      titles: boolean;
      prompt: PromptContent[];
      messageId?: string;
      /**
       * Work a spoken conversation handed over, with the user's recorded words for a model that
       * listens. `followed`: a live conversation answers it when the prompt ends, so the prompt
       * ends with its own turn rather than wait for background work that turn started.
       */
      spoken?: { speech: ContentBlock[]; followed?: boolean };
      settled: () => void;
    },
  ) {
    this.hooks = new SessionPromptHooks(opened, options.client);
    this.steering = new TurnSteering({
      session: opened.session,
      hooks: this.hooks,
      client: options.client,
      signal: this.controller.signal,
      ...(options.messageId ? { messageId: options.messageId } : {}),
    });
    const { session, agent } = opened;
    this.updates = new TurnUpdates(session.id, options.version, options.client, session.cwd);
    this.sendNow = createSendNow({
      liveTurnGeneration: () => (this.roundRunning ? this.rounds : null),
      waitingPrompts: () => this.steering.waiting,
      toolsRunning: () => this.updates.toolsRunning,
      permissionPending: () => peekPermission() !== null,
      backgroundCurrentTool: () => backgroundMovableCalls("queued_input").length > 0,
      endTurnForQueuedInput: () => {
        this.cutForSteers = true;
        agent.cancel();
      },
    });
  }

  cancel(): void {
    this.steering.retainContinuation();
    this.controller.abort();
    this.opened.agent.cancel();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    void this.execute().then(
      (result) => {
        this.options.settled();
        this.completion.resolve(result);
      },
      (error: unknown) => {
        this.options.settled();
        this.completion.reject(error);
      },
    );
  }

  private async execute(): Promise<TurnResult> {
    const { opened, options, updates } = this;
    const { session, agent, broker } = opened;
    const send = (update: ProtocolObject): Promise<void> => updates.send(update);
    const stopServing = servePermissions({
      client: options.client,
      version: options.version,
      sessionId: session.id,
      signal: this.controller.signal,
      update: send,
    });
    agent.deps.userInputAvailable = options.questionsAvailable;
    const stopQuestions = serveQuestions({
      client: options.client,
      version: options.version,
      sessionId: session.id,
      available: options.questionsAvailable,
      signal: this.controller.signal,
      update: send,
    });
    const restoreMcp = activateSessionMcp(opened.mcp);
    let reason = "end_turn";
    let failure: string | undefined;
    let failureClass: string | undefined;
    let providerStopped = false;
    let quotaStop: QuotaStop | undefined;
    let interruptedWait: string | undefined;
    let roundUsage = emptyUsage();
    const usage = emptyUsage();
    let partialText = "";
    let partialTextRuns: AssistantTextRun[] = [];
    // A round cut to send the steers now ends cancelled, yet the turn goes on.
    let cut = false;
    const halted = (): boolean => agent.cancelled && !cut;
    const commitUsage = (): void => {
      usage.inputTokens += roundUsage.inputTokens;
      usage.outputTokens += roundUsage.outputTokens;
      usage.cacheReadInputTokens += roundUsage.cacheReadInputTokens;
      usage.cacheCreationInputTokens += roundUsage.cacheCreationInputTokens;
      usage.thoughtTokens = (usage.thoughtTokens ?? 0) + (roundUsage.thoughtTokens ?? 0);
      roundUsage = emptyUsage();
    };
    try {
      if (!this.controller.signal.aborted) {
        const blocks = [...promptBlocks(options.prompt), ...(options.spoken?.speech ?? [])];
        const text = recordedText(blocks);
        const pending = this.hooks.screen(text, options.messageId);
        let screened: ScreenedPrompt = pending instanceof Promise ? await pending : pending;
        if (screened.decision.blocked)
          return await this.refusePrompt(screened.decision.reason, updates);
        if (this.controller.signal.aborted)
          return await this.finishUnaccepted("cancelled", updates);
        agent.rebindSessionIdentity();
        setTrackedCwd(session.cwd);
        setTaskOutputSession({ sessionId: session.id, cwd: session.cwd });
        initScratchpadDir(session.cwd, session.id);
        loadCorpus({ config: agent.deps.config, cwd: session.cwd });
        restoreReadStateFromRecords(session.records);
        restoreDiscoveredToolsFromRecords(session.records);
        agent.deps.getLastUsage = () =>
          latestContextUsageSnapshotFromSessionRecords(
            session.records,
            broker.read(),
            session.usageRecords,
          );
        updateSessionStatus(session.id, session.cwd, "busy");
        if (options.version === 2) await send({ sessionUpdate: "state_update", state: "running" });
        agent.deps.sessionMcpInstructions = opened.mcp.instructions;
        let records = new ConversationRecords(session, broker.read());
        for (;;) {
          if (this.controller.signal.aborted)
            return await this.finishUnaccepted("cancelled", updates);
          if (!this.hooks.fresh(screened)) {
            const pending = this.hooks.screen(text, options.messageId);
            screened = pending instanceof Promise ? await pending : pending;
          }
          if (screened.decision.blocked)
            return await this.refusePrompt(screened.decision.reason, updates);
          records = new ConversationRecords(session, broker.read());
          let accepted = false;
          const current = screened;
          await records.prompt(blocks, {
            ...(options.messageId ? { messageId: options.messageId } : {}),
            prompt: options.prompt,
            additionalContext: current.decision.additionalContext,
            ...(options.spoken ? { fromVoice: true } : {}),
            accept: () => {
              accepted = !this.controller.signal.aborted && this.hooks.fresh(current);
              return accepted;
            },
          });
          if (accepted) break;
        }
        markLastClient(session);
        if (options.titles) titleSession(opened, text, options.client);
        agent.setPendingUserInputDrainer(() => this.steering.drain(records));
        let input = withHookContext(blocks, screened.decision.additionalContext);
        await letGoOfRemovedSignIns(session, broker);
        do {
          // A session whose sign-in of its provider cannot be used sends nothing and says why.
          const signInStop = sessionSignInStop(
            { sessionId: session.id, cwd: session.storageCwd },
            broker.read().provider,
          );
          if (signInStop) {
            failure = signInStop.message;
            break;
          }
          this.steering.startInput(input);
          this.rounds += 1;
          this.roundRunning = true;
          try {
            for await (const event of agent.runTurn(input)) {
              await records.event(event);
              await updates.event(event);
              if (event.kind === "queued_input_drained")
                await this.steering.publish(event.messages, updates);
              if (event.kind === "message_start") {
                opened.context.requestStarted();
                commitUsage();
                partialText = "";
                partialTextRuns = [];
              }
              if (event.kind === "text_delta") {
                partialText += event.text;
                appendAssistantTextRun(partialTextRuns, event);
              }
              if (event.kind === "usage") {
                roundUsage = { ...roundUsage, ...event };
                opened.context.reported(event);
                await this.sendContext();
              }
              if (event.kind === "compact_done" && event.mode !== "failed") {
                opened.context.compacted();
                await this.sendContext();
              }
              if (event.kind === "turn_end") {
                reason = stopReason(event.stopReason);
                partialText = "";
                partialTextRuns = [];
              }
              if (event.kind === "error") {
                failure = event.error;
                failureClass = event.meta?.errorClass;
              }
              if (event.kind === "quota_exhausted") {
                failure = event.message;
                failureClass = event.meta?.errorClass;
                providerStopped = true;
                quotaStop = quotaStopOf(event);
                readResetStatusAtStop(event, { sessionId: session.id, cwd: session.storageCwd });
              }
            }
          } finally {
            this.roundRunning = false;
          }
          input = [];
          cut = this.cutForSteers && !this.controller.signal.aborted;
          this.cutForSteers = false;
          if (cut) {
            await this.keepInterruptedReply(partialText, partialTextRuns, false);
            await updates.finishTools(true);
            partialText = "";
            partialTextRuns = [];
          }
          while (
            options.spoken?.followed !== true &&
            !failure &&
            !halted() &&
            !this.controller.signal.aborted &&
            hasBlockingSessionTask(session.id) &&
            !emitQueue.hasPendingAutoTurn(session.id) &&
            !this.steering.hasPending
          )
            await waitForSessionTaskChange(
              AbortSignal.any([this.controller.signal, this.steering.wakeSignal]),
              session.id,
            );
          if (!failure && !halted() && !this.controller.signal.aborted)
            input = await this.steering.continuation(records, updates);
        } while (
          !failure &&
          !halted() &&
          !this.controller.signal.aborted &&
          (input.length > 0 || this.steering.hasPending || emitQueue.hasPendingAutoTurn(session.id))
        );
      }
      if (this.controller.signal.aborted || (halted() && !providerStopped)) {
        reason = "cancelled";
        await this.keepInterruptedReply(partialText, partialTextRuns, true);
        // The stop tells a client what the turn was waiting for; the terminal does not draw it.
        const wait = takeInterruptedWait(session.id);
        if (wait) {
          interruptedWait = interruptedWaitText(wait, Date.now());
          turnNotice(session, interruptedWait, "notice");
        }
      }
    } catch (error) {
      if (this.controller.signal.aborted) reason = "cancelled";
      else failure = error instanceof Error ? error.message : "Turn failed";
    } finally {
      agent.setPendingUserInputDrainer(null);
      await this.steering.close();
      stopServing();
      stopQuestions();
      restoreMcp();
      updateSessionStatus(session.id, session.cwd, "idle");
    }
    commitUsage();
    if (failure)
      await appendRecord(session, {
        type: "api_error",
        ts: nowIso(),
        content: failure,
        // The record names the kind of failure when the provider's event said one.
        error: failureClass ?? failure,
        provider: broker.read().provider,
        model: broker.read().model,
      });
    await updates.finishTools(reason === "cancelled");
    await keepListedWhileHeld(sessionPathForCwd(session.storageCwd, session.id));
    const totals = {
      totalTokens: totalTokenTotals({ ...usage, thoughtTokens: usage.thoughtTokens ?? 0 }),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedReadTokens: usage.cacheReadInputTokens,
      cachedWriteTokens: usage.cacheCreationInputTokens,
      thoughtTokens: usage.thoughtTokens ?? 0,
    };
    const signInStop =
      failure && !quotaStop
        ? signInStopOf(
            { sessionId: session.id, cwd: session.storageCwd },
            broker.read().provider,
            failure,
          )
        : undefined;
    const stopError: TurnResult["error"] =
      failure && reason !== "cancelled"
        ? quotaStop
          ? { code: QUOTA_STOP, message: failure, data: quotaStop }
          : signInStop
            ? { code: SIGN_IN_STOP, message: failure, data: signInStop }
            : { code: -32603, message: failure }
        : undefined;
    // The stop says why the turn ended. A v1 reply carries an error only on an ended turn,
    // so a v1 refusal or token limit says why once in a message instead.
    const stopCarriesError = options.version === 2 || reason === "end_turn";
    if (stopError && !stopCarriesError)
      await updates.chunk("agent_message_chunk", stopError.message, crypto.randomUUID());
    const result: TurnResult = {
      stopReason: reason,
      usage: totals,
      ...(stopError && stopCarriesError ? { error: stopError } : {}),
      ...(interruptedWait ? { _meta: { [INTERRUPTED_WAIT_META]: interruptedWait } } : {}),
    };
    if (options.version === 2)
      await send({ sessionUpdate: "state_update", state: "idle", ...result });
    return result;
  }

  private async sendContext(): Promise<void> {
    const update = this.opened.context.update();
    if (update) await this.updates.send(update);
  }

  /**
   * Keeps the reply a stopped round streamed so far. A stop the user asked for also
   * tells the model it was interrupted; a round cut to send the steers now does not.
   */
  private async keepInterruptedReply(
    partialText: string,
    partialTextRuns: AssistantTextRun[],
    showFeedback: boolean,
  ): Promise<void> {
    const { session, broker } = this.opened;
    const interruption = computeInterruptionResult({
      entries: [],
      partialText,
      partialTextRuns: persistedTextRuns(partialTextRuns),
      committedLen: 0,
      streamingId: partialText ? "acp-partial" : null,
      currentTurnUserId: "acp-user",
      showFeedback,
      partialIdFallback: "acp-partial",
      interruptId: "acp-interruption",
      ...broker.read(),
      nowIso: nowIso(),
    });
    if (interruption.assistantMessageToPush)
      session.messages.push(interruption.assistantMessageToPush);
    if (interruption.assistantRecordToAppend)
      await appendRecord(session, interruption.assistantRecordToAppend);
    if (interruption.userMessageToPush) session.messages.push(interruption.userMessageToPush);
    if (interruption.userRecordToAppend)
      await appendRecord(session, interruption.userRecordToAppend);
  }

  private async refusePrompt(reason: string, updates: TurnUpdates): Promise<TurnResult> {
    await this.options.client.notify("_otherside/session_prompt_blocked", {
      sessionId: this.opened.session.id,
      ...(this.options.messageId ? { messageId: this.options.messageId } : {}),
      reason,
    });
    return this.finishUnaccepted("refusal", updates);
  }

  private async finishUnaccepted(reason: string, updates: TurnUpdates): Promise<TurnResult> {
    const result: TurnResult = {
      stopReason: reason,
      usage: {
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
      },
    };
    if (this.options.version === 2)
      await updates.send({ sessionUpdate: "state_update", state: "idle", ...result });
    return result;
  }
}

/** A session this agent holds stays listed by its title and last client however long it grows. */
async function keepListedWhileHeld(path: string): Promise<void> {
  try {
    await restampSessionTitles(path);
    await restampLastClient(path);
  } catch (error) {
    process.stderr.write(
      `ACP turn end: ${error instanceof Error ? error.message : "metadata restamp failed"}\n`,
    );
  }
}

import { expandCommand } from "@/commands/expansion.ts";
import {
  type PermissionProbe,
  type PermissionResolver,
  runAsMainAgent,
  runWithPermissionProbe,
} from "@/engine/agents/agent-context.ts";
import { startCommandFork } from "@/engine/background/subagents/command-fork.ts";
import {
  commandForkBusyText,
  commandForkLaunchMarker,
  commandForkLaunchText,
} from "@/engine/background/subagents/command-fork-launch.ts";
import { dispatchSkillFork } from "@/engine/background/subagents/dispatcher.ts";
import { recordPluginPartUse } from "@/engine/plugins/usage.ts";
import type { Agent } from "@/engine/queue/index.ts";
import {
  resolvePermission,
  runsWithoutPrompt,
} from "@/engine/queue/runtime/permission-resolution.ts";
import type { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import type { TurnLifecycle } from "@/engine/queue/runtime/turn/lifecycle.ts";
import { createTurnErrorSink, type TurnFailure } from "@/engine/queue/turn/turn-error.ts";
import { commandInvocationHeader } from "@/engine/session/command-invocation.ts";
import type { Session } from "@/engine/session/index.ts";
import {
  appendRecord,
  nowIso,
  persistLocalCommand,
  revokeLastUnansweredUserMessage,
} from "@/engine/session/index.ts";
import type { TranscriptWrite } from "@/engine/session/record/types.ts";
import { userMayInvokeSkill } from "@/engine/skills/overrides.ts";
import { get as getSkill, type Skill } from "@/engine/skills/registry.ts";
import { recordSkillUse } from "@/engine/skills/usage.ts";
import { skillInstructions } from "@/engine/tools/builtins/skill.ts";
import { classifyError, classifyProviderError } from "@/engine/transport/errors.ts";
import { isAgentAutoBackgroundEnabled } from "@/kernel/config/agent-auto-background.ts";
import { RequestRetryExhaustedError } from "@/kernel/std/types/error-meta.ts";
import type { ForkEvent } from "@/kernel/std/types/events.ts";
import type { BrokerHandle, RequestContext } from "@/kernel/std/types/request.ts";
import type { MutableRef } from "@/kernel/std/types/state.ts";

export interface RunSkillDeps {
  session: Session;
  broker: BrokerHandle;
  agent: Agent;
  setTranscript: (value: TranscriptWrite) => void;
  skillAbortRef: MutableRef<AbortController | null>;
  turnGuard: TurnGuard;
  runSubmittedTurnRef: MutableRef<
    (
      text: string,
      opts?: { additionalContext?: string[]; workflowRequested?: boolean },
    ) => Promise<void>
  >;
  requestBackgroundResumeRef: MutableRef<() => void>;
  nextTranscriptId: (prefix: string) => string;
  routeForkEvent: (event: ForkEvent) => void;
  turnLifecycle: TurnLifecycle;
  emitPushEvent: (type: string, text: string) => void;
}

export type RunSkillFn = (skillName: string, args: string, slashText: string) => Promise<void>;

export function createRunSkill(deps: RunSkillDeps): RunSkillFn {
  const {
    session,
    broker,
    agent,
    setTranscript,
    skillAbortRef,
    turnGuard,
    runSubmittedTurnRef,
    requestBackgroundResumeRef,
    nextTranscriptId,
    routeForkEvent,
    turnLifecycle,
  } = deps;

  const permissionDeps = {
    agentDeps: agent.deps,
    injections: agent.injections,
    sessionAllowedToolPatterns: agent.sessionAllowedToolPatterns,
  };
  const permissionProbe: PermissionProbe = (call) => runsWithoutPrompt(permissionDeps, call);

  // Without a signal of its own, a resolver answers under the stop signal of
  // whichever run's tool is asking.
  const permissionResolverFor = (signal?: AbortSignal): PermissionResolver => {
    return (call) => resolvePermission(permissionDeps, call, signal);
  };

  /**
   * The command becomes a background agent labelled with its name, and the
   * prompt is the user's again at once. Its line and launch go into the
   * conversation as a local command, so the model knows the work is out and
   * does not take it up itself; the result returns as the agent's task
   * notification.
   */
  const launchInBackground = async (
    skill: Skill,
    args: string,
    slashText: string,
  ): Promise<void> => {
    const state = broker.read();
    const userId = nextTranscriptId("u");
    const started = startCommandFork({
      commandName: skill.name,
      args,
      body: skillInstructions(skill, args),
      forkStart: skill.forkStart,
      conversation: [...session.messages],
      ctx: {
        provider: state.provider,
        model: state.model,
        effort: state.effort,
        fastMode: state.fastMode,
        showThinkingSummaries: agent.deps.config.showThinkingSummaries ?? true,
        permissionMode: state.permissionMode,
        sessionId: session.id,
        // The fork attributes its file mutations to the command's own line,
        // however many turns the conversation takes while it runs.
        rewindTurnId: userId,
        cwd: session.cwd,
        broker,
        // Its progress lives on its agent row; only its tokens reach the
        // session's usage, the same as when the command held the turn.
        eventSink: (event) => {
          if (event.kind === "fork_usage") routeForkEvent(event);
        },
      },
      permissionResolver: permissionResolverFor(),
    });
    if (!started.started) {
      const id = nextTranscriptId("slash_err");
      const text = commandForkBusyText(started.running);
      setTranscript((t) => [...t, { id, kind: "slash_error", text }]);
      return;
    }
    const launched = started.launch;
    session.append("user_input", { text: slashText });
    const launchText = commandForkLaunchText(launched);
    const outputId = nextTranscriptId("cmd_out");
    setTranscript((t) => [
      ...t,
      { id: userId, kind: "user", text: slashText },
      { id: outputId, kind: "command_output", text: launchText },
    ]);
    const sessionId = session.id;
    await turnGuard.afterTurn(async () => {
      // A conversation cleared or swapped meanwhile is not where the command ran.
      if (session.id !== sessionId) return;
      await persistLocalCommand({
        session,
        commandName: skill.name,
        args,
        stdout: launchText,
        metaMessages: [commandForkLaunchMarker(launched)],
        provider: state.provider,
        model: state.model,
        permissionMode: state.permissionMode,
      });
    });
  };

  /** The command holds the turn until its fork answers, and the answer is the session's. */
  const runInForeground = async (skill: Skill, args: string, slashText: string): Promise<void> => {
    const state = broker.read();
    const userId = nextTranscriptId("u");
    session.append("user_input", { text: slashText });
    const userRecordUuid = crypto.randomUUID();
    await appendRecord(session, {
      uuid: userRecordUuid,
      type: "user_message",
      ts: nowIso(),
      content: slashText,
      provider: state.provider,
      model: state.model,
    });
    setTranscript((t) => [...t, { id: userId, kind: "user", text: slashText }]);
    const conversation = [...session.messages];

    const skillAbort = new AbortController();
    skillAbortRef.current = skillAbort;

    // An aborted or crashed fork throws instead of reporting completion, which
    // would leave its row live for good — and a live row holds everything after
    // it out of the document. Whatever the fork did not finish, the runner ends.
    let openForkId: string | null = null;
    const routeOwnForkEvent = (event: ForkEvent): void => {
      if (event.parentToolCallId === undefined) {
        if (event.kind === "fork_start") openForkId = event.forkId;
        if (event.kind === "fork_complete" && event.forkId === openForkId) openForkId = null;
      }
      routeForkEvent(event);
    };
    const endUnfinishedFork = (): void => {
      if (openForkId === null) return;
      routeOwnForkEvent({
        kind: "fork_complete",
        forkId: openForkId,
        output: "",
        isError: !skillAbort.signal.aborted,
      });
    };

    const ctx: RequestContext = {
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      fastMode: state.fastMode,
      showThinkingSummaries: agent.deps.config.showThinkingSummaries ?? true,
      permissionMode: state.permissionMode,
      sessionId: session.id,
      // The skill fork attributes its file mutations to this turn directly,
      // instead of arming the session-global turn (which races the dispatch loop).
      rewindTurnId: userId,
      cwd: session.cwd,
      broker,
      eventSink: routeOwnForkEvent,
      abortSignal: skillAbort.signal,
    };

    const body = skillInstructions(skill, args);

    turnLifecycle.beginTurn("skill", { startedAt: Date.now() });
    // The skill is a first-class turn in the guard: begin() inside the try so the
    // finally always settles it, and a cancel (abort) during the skill bumps the
    // generation so settle() returns false → wasCancelled, skipping auto-resume.
    // Stays null if begin() reports a turn already live (the submit gate prevents
    // that today) — never settle a generation this skill does not own.
    let skillGen: number | null = null;
    const skillSessionId = session.id;
    const ownsSkillTurn = () =>
      session.id === skillSessionId &&
      skillGen !== null &&
      turnGuard.generation === skillGen &&
      !skillAbort.signal.aborted;
    const reportTurnError = createTurnErrorSink({
      session,
      provider: state.provider,
      model: state.model,
      isCurrent: ownsSkillTurn,
      settleReply: async () => {},
      setTranscript,
      emitPushEvent: deps.emitPushEvent,
    });
    let retainedFailedInput = false;
    const reportSkillFailure = async (failure: TurnFailure): Promise<void> => {
      if (!ownsSkillTurn()) return;
      if (!retainedFailedInput) {
        retainedFailedInput = true;
        session.messages.push({ role: "user", content: [{ type: "text", text: slashText }] });
      }
      await reportTurnError(failure);
    };
    try {
      skillGen = turnGuard.begin();
      const result = await dispatchSkillFork({
        ctx,
        name: skill.name,
        body,
        args,
        forkStart: skill.forkStart,
        conversation,
        permissionResolver: permissionResolverFor(skillAbort.signal),
      });
      if (result.requestError) {
        await reportSkillFailure(result.requestError);
      } else if (result.output.length > 0 && !skillAbort.signal.aborted) {
        await appendRecord(session, {
          type: "assistant_message",
          ts: nowIso(),
          content: result.output,
          provider: state.provider,
          model: state.model,
        });
      }
    } catch (err) {
      if (skillAbort.signal.aborted) {
        const lastRecord = session.records.at(-1);
        const matchesOwner =
          lastRecord !== undefined && "uuid" in lastRecord && lastRecord.uuid === userRecordUuid;
        if (matchesOwner && (skillGen === null || turnGuard.generation <= skillGen + 1)) {
          revokeLastUnansweredUserMessage(session);
        }
      } else {
        const meta =
          err instanceof RequestRetryExhaustedError
            ? err.meta
            : classifyError({
                err,
                decision: classifyProviderError(err, {
                  provider: state.provider,
                  model: state.model,
                }),
                provider: state.provider,
                model: state.model,
                attempt: 1,
                source: "stream-retry",
              });
        await reportSkillFailure({
          message: err instanceof Error ? err.message : String(err),
          meta,
        });
      }
    } finally {
      endUnfinishedFork();
      if (skillAbortRef.current === skillAbort) skillAbortRef.current = null;
      if (skillGen === null || turnGuard.generation <= skillGen + 1) {
        turnLifecycle.endTurn("skill");
      }
      const wasCancelled = skillGen !== null && !turnGuard.settle(skillGen);
      if (!wasCancelled) requestBackgroundResumeRef.current();
    }
  };

  return async function runSkill(
    skillName: string,
    args: string,
    slashText: string,
  ): Promise<void> {
    const skill = getSkill(skillName);
    // The one shape an inline command takes: the typed line stays the visible
    // message and the resolved words ride alongside it, named, as context. Both
    // a skill and a plugin's command file go out this way.
    const submitInline = async (body: string): Promise<void> => {
      const content = `${commandInvocationHeader({ name: skillName, args })}${body}`;
      await runSubmittedTurnRef.current(slashText, {
        additionalContext: [content],
        ...(skill?.builtin && skill.requestsWorkflow ? { workflowRequested: true } : {}),
      });
    };
    const reportUnknown = (): void => {
      const id = nextTranscriptId("sys");
      setTranscript((t) => [
        ...t,
        {
          id,
          kind: "system",
          text: `unknown skill: ${skillName}`,
          isError: true,
        },
      ]);
    };

    if (!skill) {
      // A plugin's command file answers to a name the skill registry never
      // holds. It is prose standing in for a prompt just the same, so it takes
      // the inline shape rather than being turned away as unknown.
      const expansion = expandCommand(skillName, args);
      if (!expansion) {
        reportUnknown();
        return;
      }
      await submitInline(expansion.prompt);
      return;
    }
    if (!userMayInvokeSkill(skill)) {
      reportUnknown();
      return;
    }
    recordSkillUse(skill.name);
    if (skill.source === "plugin") recordPluginPartUse(skill.name);
    if (skill.context !== "fork") {
      await submitInline(skillInstructions(skill, args));
      return;
    }
    const runFork = isAgentAutoBackgroundEnabled() ? launchInBackground : runInForeground;
    // A typed command belongs to the session, not the async callback that woke its input loop.
    await runAsMainAgent(() =>
      runWithPermissionProbe(permissionProbe, () => runFork(skill, args, slashText)),
    );
  };
}

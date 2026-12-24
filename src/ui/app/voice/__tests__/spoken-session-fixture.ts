import * as providers from "@/engine/providers/registry.ts";
import { turnHost } from "@/engine/queue/runtime/__tests__/turn-fixture.ts";
import { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { runTurn } from "@/engine/queue/runtime/turn/loop.ts";
import { Session } from "@/engine/session/index.ts";
import {
  type ManualApprovalNoticeClock,
  manualApprovalNoticeClock,
} from "@/engine/voice/__tests__/approval-notice-clock-fixture.ts";
import type { WorkDelegate } from "@/engine/voice/conversation/contract.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { makeMacrotaskBatch } from "@/kernel/std/perf/macrotask-batch.ts";
import type { DrainedQueuedMessage } from "@/kernel/std/types/events.ts";
import type { SubmitPrompt } from "@/store/turn-run/index.ts";
import { makeSessionDeps } from "@/ui/app/dispatch/__tests__/dispatch-deps-fixture.ts";
import type { PromptHookGate } from "@/ui/app/dispatch/prompt-hook-gate.ts";
import { createHandleSlash } from "@/ui/app/dispatch/slash.ts";
import { createSubmitPrompt } from "@/ui/app/dispatch/submit-prompt.ts";
import { createRunSubmittedTurn } from "@/ui/app/dispatch/submitted-turn.ts";
import { createPendingInputDrainer } from "@/ui/app/drain/pending-input-drainer.ts";
import { createPostTurnDrain } from "@/ui/app/drain/post-turn.ts";
import { createSessionDelegate, type SessionDelegateDeps } from "@/ui/app/voice/delegate.ts";

/** A tool the session's model asks for in its first reply. */
export interface FirstTool {
  name: string;
  input: Record<string, unknown>;
}

export interface SpokenSession {
  session: Session;
  guard: TurnGuard;
  submit: SubmitPrompt;
  /** The body of every request the session's model received, in order. */
  requests: string[];
  /** The session's conversation as each request was built. */
  conversationAtRequest: string[];
  /** The clock that paces the spoken approval notice of `delegate`. */
  clock: ManualApprovalNoticeClock;
  /** The session's delegate for spoken work, as a call holds it. */
  delegate: WorkDelegate;
  /** Another delegate on the same session, with `deps` in place of the defaults. */
  delegateWith(deps: Partial<SessionDelegateDeps>): WorkDelegate;
  /** The model's next reply waits until `release`. */
  holdNextReply(): void;
  release(): void;
}

/**
 * A session whose turns run the real turn loop against the Anthropic provider answering on cue:
 * given a tool, its first reply asks for that tool, and every other reply answers
 * `placeholder answer <n>` for the n-th request. Replaces the Anthropic provider; the caller
 * registers it back.
 */
export function spokenSession(root: string, tool?: FirstTool): SpokenSession {
  const provider = providers.get("anthropic");
  const session = new Session("voice-delegate", root);
  const guard = new TurnGuard();
  const deps = makeSessionDeps(session, guard);
  deps.transcriptBatch = makeMacrotaskBatch();
  let activeDrainer: (() => Promise<DrainedQueuedMessage[]>) | null = null;
  const baseHost = turnHost(session.id, { cwd: root });
  const host = {
    ...baseHost,
    pendingUserInputDrainer: async () => (await activeDrainer?.()) ?? [],
  };
  host.deps.session = session;
  host.deps.broker = deps.broker;
  host.deps.config = { ...DEFAULT_CONFIG, memoryRecall: false };
  deps.agent.runTurn = (blocks, keyword) => runTurn(host, blocks, keyword);
  deps.agent.setPendingUserInputDrainer = (drainer) => {
    activeDrainer = drainer;
  };
  const passThroughHook: PromptHookGate = async (_text, submit) => {
    await submit([]);
    return true;
  };
  const readScreening = () => ({ hooks: "none", permissionMode: "default" });
  deps.postTurnDrain = createPostTurnDrain(readScreening);
  deps.pendingInputDrainer = createPendingInputDrainer({
    promptHookGate: passThroughHook,
    readScreening,
  });
  const requests: string[] = [];
  const conversationAtRequest: string[] = [];
  const held: Array<() => void> = [];
  let holdNext = false;
  providers.register({
    ...provider,
    startStreamAttempt: (_ctx, body) => {
      requests.push(JSON.stringify(body));
      conversationAtRequest.push(JSON.stringify(session.messages));
      const hold = holdNext;
      holdNext = false;
      return {
        events: (async function* () {
          if (hold) await new Promise<void>((resolve) => held.push(resolve));
          yield { kind: "message_start" as const, id: `reply-${requests.length}` };
          if (tool && requests.length === 1) {
            yield { kind: "tool_call_complete" as const, id: "call-spoken", ...tool };
            yield { kind: "message_stop" as const, stop_reason: "tool_calls" as const };
            return;
          }
          yield { kind: "text_delta" as const, text: `placeholder answer ${requests.length}` };
          yield { kind: "message_stop" as const, stop_reason: "stop" as const };
        })(),
        abort: () => {},
      };
    },
  });
  const requestBackgroundResume = (): void => {};
  const handleSlash = createHandleSlash(deps, requestBackgroundResume);
  const run = createRunSubmittedTurn(deps, { handleSlash, requestBackgroundResume });
  const submit = createSubmitPrompt({
    turnGuard: guard,
    promptHookGate: passThroughHook,
    runSubmittedTurn: run,
    handleSlash,
    requestBackgroundResume,
    showDismissibleError: deps.showDismissibleError,
  });
  const clock = manualApprovalNoticeClock();
  const delegateWith = (overrides: Partial<SessionDelegateDeps>): WorkDelegate =>
    createSessionDelegate({
      session,
      submit,
      isIdle: () => !guard.active,
      isRunning: () => guard.active,
      wake: requestBackgroundResume,
      approvalNoticeClock: clock,
      ...overrides,
    });
  return {
    session,
    guard,
    submit,
    requests,
    conversationAtRequest,
    clock,
    delegate: delegateWith({}),
    delegateWith,
    holdNextReply: () => {
      holdNext = true;
    },
    release: () => {
      for (const resolve of held.splice(0)) resolve();
    },
  };
}

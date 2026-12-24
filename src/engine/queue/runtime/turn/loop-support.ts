import { takeMetaMessages, waitForMetaMessages } from "@/engine/queue/meta-messages.ts";
import type { CompactOrchestrationDeps } from "@/engine/queue/runtime/compact/orchestration.ts";
import { makeRequestContext } from "@/engine/queue/runtime/request-context.ts";
import { joinMetaMessages, modelOnlyMessageRecord } from "@/engine/session/meta-message.ts";
import { nowIso } from "@/engine/session/record/index.ts";
import type { TurnLoopHost } from "./types.ts";

export function compactDepsFor(host: TurnLoopHost): CompactOrchestrationDeps {
  return {
    agentDeps: host.deps,
    state: host.compactState,
    turnId: host.currentTurnId,
    activeAbortController: () => host.activeAbortController,
    setActiveAbortController: (ctrl) => {
      host.activeAbortController = ctrl;
    },
    injections: host.injections,
    makeCtx: () =>
      makeRequestContext(host.deps, host.currentTurnId ?? undefined, host.currentPromptPosition),
  };
}

/**
 * Hands the meta messages waiting for this session to the request being built: each
 * joins the conversation, and the transcript, as it goes out. True when any did.
 */
export async function deliverMetaMessages(host: TurnLoopHost): Promise<boolean> {
  const session = host.deps.session;
  await waitForMetaMessages(session.id);
  const texts = takeMetaMessages(session.id);
  if (texts.length === 0) return false;
  const { provider, model, permissionMode } = host.deps.broker.read();
  const ts = nowIso();
  const records = texts.map((text) =>
    modelOnlyMessageRecord(text, ts, { provider, model, permissionMode }),
  );
  joinMetaMessages(session, records).catch(() => {});
  return true;
}

import { anthropicFailureText } from "@/engine/providers/anthropic/lane.ts";
import { anthropicSignInForQuestion } from "@/engine/providers/anthropic/request-sign-in.ts";
import { appendRecord } from "@/engine/session/append.ts";
import type { ApiErrorRecord } from "@/engine/session/record/schema.ts";
import type { Session } from "@/engine/session/record/state.ts";
import type { TranscriptWrite } from "@/engine/session/record/types.ts";
import type { ErrorMeta } from "@/engine/transport/error-meta.ts";

export interface TurnFailure {
  message: string;
  meta?: ErrorMeta;
}

function formatTurnFailure(
  failure: TurnFailure,
  route: { provider: string; model: string; session: Session },
): string {
  if (failure.meta?.displayText !== undefined) return failure.meta.displayText;
  const context = failure.meta?.providerContext;
  const provider = context?.provider ?? route.provider;
  const status = context?.status;
  const detail = failure.meta?.rawDetail || failure.message;
  if (provider !== "anthropic") return detail;
  const signIn = anthropicSignInForQuestion({
    sessionId: route.session.id,
    cwd: route.session.storageCwd,
  });
  return anthropicFailureText(signIn, {
    ...(status !== undefined ? { status } : {}),
    detail,
    model: context?.model ?? route.model,
    ...(failure.meta ? { meta: failure.meta } : {}),
  });
}

export function createTurnErrorSink(deps: {
  session: Session;
  provider: string;
  model: string;
  isCurrent: () => boolean;
  settleReply: () => Promise<unknown>;
  setTranscript: (update: TranscriptWrite) => void;
  emitPushEvent: (type: string, text: string) => void;
}): (failure: TurnFailure) => Promise<void> {
  let reported = false;
  return async (failure) => {
    if (reported || !deps.isCurrent() || failure.meta?.errorClass === "subagent-background") return;
    reported = true;
    await deps.settleReply();
    if (!deps.isCurrent()) return;
    const context = failure.meta?.providerContext;
    const record: ApiErrorRecord = {
      type: "api_error",
      uuid: crypto.randomUUID(),
      ts: new Date().toISOString(),
      content: formatTurnFailure(failure, deps),
      error: failure.meta?.errorClass ?? "unknown",
      ...(failure.meta?.truncatedAfterOutput ? { truncatedAfterOutput: true } : {}),
      provider: context?.provider ?? deps.provider,
      model: context?.model ?? deps.model,
      ...(context?.status !== undefined ? { status: context.status } : {}),
      ...(context?.attempt !== undefined ? { attempt: context.attempt } : {}),
    };
    deps.setTranscript((entries) => [
      ...entries,
      { id: record.uuid!, kind: "api_error", text: record.content },
    ]);
    deps.emitPushEvent("error", JSON.stringify({ message: record.content }));
    await appendRecord(deps.session, record);
  };
}

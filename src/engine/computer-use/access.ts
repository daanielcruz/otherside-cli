import { AsyncLocalStorage } from "node:async_hooks";
import { devtoolBoolean, devtoolNumber, devtoolPath } from "@/devtools/settings.ts";
import type { RecordProviderUsageFn } from "@/engine/session/usage/record-provider-usage.ts";
import { ask, permissionTerminalSignal } from "@/kernel/channels/permission.ts";
import { getRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import type { ToolCall } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { WindowPolicy } from "./policy.ts";
import { computerUseSignal } from "./session.ts";

export interface LocalWindowTurn {
  sessionId: string;
  record: RecordProviderUsageFn;
}
export const localWindowTurn = new AsyncLocalStorage<LocalWindowTurn | undefined>();

interface Grant {
  sessionId: string;
  activation: AbortSignal;
  rule(): Promise<WindowPolicy["rule"]>;
}
const approvedCalls = new WeakMap<ToolCall, Grant>();
export function bindWindowCall(call: ToolCall, grant: Grant) {
  approvedCalls.set(call, grant);
}

export function consumeWindowCall(call: ToolCall, ctx: RequestContext) {
  const grant = approvedCalls.get(call);
  approvedCalls.delete(call);
  const terminal = permissionTerminalSignal();
  const turn = localWindowTurn.getStore();
  if (
    !grant ||
    !turn ||
    !terminal ||
    turn.sessionId !== ctx.sessionId ||
    grant.sessionId !== ctx.sessionId ||
    ctx.agentId !== undefined ||
    ctx.agentOwnerId !== undefined ||
    ctx.isForkChild ||
    ctx.workflowAgent ||
    ctx.bgTaskId !== undefined ||
    ctx.abortSignal?.aborted
  )
    return;
  const { activation } = grant;
  function validate() {
    if (
      getRuntimeKind() !== "interactive" ||
      devtoolPath("codexRawStreamCapture") ||
      devtoolPath("codexRawStreamReplay") ||
      devtoolBoolean("heapDumpEnabled") ||
      devtoolNumber("heapDumpAutoMb") !== undefined ||
      terminal?.aborted ||
      activation.aborted ||
      computerUseSignal(ctx.sessionId) !== activation
    )
      throw new Error("Computer Use disabled.");
  }
  validate();
  return { ...grant, terminal, validate, record: turn.record };
}

export type WindowAccess = NonNullable<ReturnType<typeof consumeWindowCall>>;

export async function reviewWindow(input: {
  sessionId: string;
  reason: string;
  details: object;
  signal: AbortSignal;
}) {
  const argsPreview = JSON.stringify(input.details).replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`,
  );
  const result = await ask(
    {
      sessionId: input.sessionId,
      toolName: "ComputerUse",
      localOnly: true,
      argsPreview,
      rule: null,
      reason: input.reason,
    },
    input.signal,
  );
  input.signal.throwIfAborted();
  return result.decision === "allow" && !result.updates.length;
}

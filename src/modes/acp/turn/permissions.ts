import {
  answer,
  type PendingPermission,
  type PermissionResult,
  PermissionResults,
  subscribe,
} from "@/kernel/channels/permission.ts";
import { parseParams } from "@/modes/acp/protocol/errors.ts";
import { permissionResponse } from "@/modes/acp/protocol/schema.ts";
import type {
  ProtocolClient,
  ProtocolObject,
  ProtocolVersion,
} from "@/modes/acp/protocol/types.ts";
import { toolCallInfo } from "./updates.ts";

function lastingApproval(pending: PendingPermission): PermissionResult | null {
  if (pending.suggestions?.length) return { decision: "allow", updates: pending.suggestions };
  const rules = pending.rules ?? (pending.rule ? [pending.rule] : []);
  return rules.length > 0 ? PermissionResults.allowAlwaysAll(rules) : null;
}

const PERMISSION_CHOICES = [
  {
    id: "allow_once",
    name: "Allow once",
    result: (_pending: PendingPermission) => PermissionResults.allow(),
  },
  { id: "allow_always", name: "Always allow this operation", result: lastingApproval },
  {
    id: "reject_once",
    name: "Deny",
    result: (_pending: PendingPermission) => PermissionResults.deny(),
  },
] as const;

export function servePermissions(options: {
  client: ProtocolClient;
  version: ProtocolVersion;
  sessionId: string;
  signal: AbortSignal;
  update: (update: ProtocolObject) => Promise<void>;
}): () => void {
  const active = new Map<string, AbortController>();
  const { client, version, sessionId, signal, update } = options;
  const ask = async (pending: PendingPermission, controller: AbortController): Promise<void> => {
    const toolCall = {
      toolCallId: pending.toolCallId ?? pending.id,
      title: pending.toolName,
      ...toolCallInfo(pending.toolName, pending.input, pending.cwd),
      status: "pending",
      rawInput: pending.input,
    };
    const choices = PERMISSION_CHOICES.flatMap((choice) => {
      const result = choice.result(pending);
      return result ? [{ id: choice.id, name: choice.name, result }] : [];
    });
    const offered = choices.map((choice) => ({
      optionId: choice.id,
      kind: choice.id,
      name: choice.name,
    }));
    try {
      if (version === 2) await update({ sessionUpdate: "state_update", state: "requires_action" });
      const params =
        version === 2
          ? {
              sessionId,
              title: `Allow ${pending.toolName}?`,
              description: pending.reason ?? pending.argsPreview,
              subject: { type: "tool_call", toolCall },
              options: offered,
            }
          : { sessionId, toolCall, options: offered };
      const response = parseParams(
        permissionResponse,
        await client.request("session/request_permission", params, controller.signal),
      );
      const outcome = response.outcome;
      const result =
        outcome.outcome === "selected"
          ? (choices.find((choice) => choice.id === outcome.optionId)?.result ??
            PermissionResults.deny())
          : PermissionResults.deny();
      if (!controller.signal.aborted) {
        if (version === 2) await update({ sessionUpdate: "state_update", state: "running" });
        if (result.decision === "allow")
          await update({
            sessionUpdate: "tool_call_update",
            toolCallId: toolCall.toolCallId,
            status: "in_progress",
          });
        answer(pending.id, result);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        process.stderr.write(
          `ACP permission: ${error instanceof Error ? error.message : "Request failed"}\n`,
        );
        answer(pending.id, PermissionResults.deny());
      }
    }
  };
  const unsubscribe = subscribe((queue) => {
    const pendingIds = new Set(queue.map((pending) => pending.id));
    for (const [id, controller] of active) {
      if (pendingIds.has(id)) continue;
      controller.abort();
      active.delete(id);
    }
    for (const pending of queue) {
      if (active.has(pending.id) || (pending.sessionId && pending.sessionId !== sessionId))
        continue;
      const controller = new AbortController();
      active.set(pending.id, controller);
      void ask(pending, controller);
    }
  });
  const cancel = (): void => {
    for (const [id, controller] of active) {
      controller.abort();
      answer(id, PermissionResults.deny());
    }
    active.clear();
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  return () => {
    unsubscribe();
    signal.removeEventListener("abort", cancel);
    cancel();
  };
}

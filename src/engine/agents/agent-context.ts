import { AsyncLocalStorage } from "node:async_hooks";
import type { PermissionDecision } from "@/engine/tools/pipeline.ts";
import type { ToolCall } from "@/kernel/std/types/message.ts";
import type { PermissionMode } from "@/kernel/std/types/permission-mode.ts";

export const MAX_AGENT_SPAWN_DEPTH = 5;

export type PermissionResolver = (call: ToolCall) => Promise<PermissionDecision>;

const permissionResolverStorage = new AsyncLocalStorage<PermissionResolver>();

export function getPermissionResolver(): PermissionResolver | undefined {
  return permissionResolverStorage.getStore();
}

export function runWithPermissionResolver<T>(resolver: PermissionResolver, fn: () => T): T {
  return permissionResolverStorage.run(resolver, fn);
}

/** Answers whether a call would run without anyone being asked, and never asks. */
export type PermissionProbe = (call: ToolCall) => Promise<boolean>;

const permissionProbeStorage = new AsyncLocalStorage<PermissionProbe>();

export function getPermissionProbe(): PermissionProbe | undefined {
  return permissionProbeStorage.getStore();
}

export function runWithPermissionProbe<T>(probe: PermissionProbe, fn: () => T): T {
  return permissionProbeStorage.run(probe, fn);
}

export interface AgentContext {
  agentId: string;
  parentAgentId?: string;
  depth: number;
  parentSessionId: string;
  agentType: "subagent";
  subagentName: string;
  // Agent-definition permission mode, pinned at spawn. When set, permission
  // resolution uses this instead of the parent's live broker mode — the
  // parent's yolo/accept-edits still win (filtered at spawn, never stored).
  permissionModeOverride?: PermissionMode;
  // Background agents cannot surface interactive permission UI. Their asks
  // auto-deny after rules and automatic allowances have been evaluated.
  shouldAvoidPermissionPrompts?: boolean;
}

const storage = new AsyncLocalStorage<AgentContext>();

export function currentSpawnedAgentScope(): AgentContext | undefined {
  return storage.getStore();
}

export function withSpawnedAgentScope<T>(context: AgentContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function runAsMainAgent<T>(fn: () => T): T {
  return storage.exit(fn);
}

// A live yolo or accept-edits beats a mode pinned at spawn; otherwise the pinned mode governs.
export function agentPermissionMode(
  live: PermissionMode,
  agent: AgentContext | undefined,
): PermissionMode {
  if (live === "yolo" || live === "accept-edits") return live;
  return agent?.permissionModeOverride ?? live;
}

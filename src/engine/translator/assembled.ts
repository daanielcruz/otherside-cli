import type { ComposedHarness } from "@/harness/composer/injections.ts";
import type { ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import type { ProviderToolDeclaration } from "./types.ts";

/** The system prompt and tools the session's last main request opened with, and the route it went to. */
export interface AssembledTurnSnapshot {
  harness: ComposedHarness;
  tools: ProviderToolDeclaration[];
  route: ProviderModelRoute;
}

const lastBySession = new Map<string, AssembledTurnSnapshot>();

export function setAssembledTurn(sessionId: string, snapshot: AssembledTurnSnapshot): void {
  lastBySession.set(sessionId, snapshot);
}

export function getAssembledTurn(sessionId: string): AssembledTurnSnapshot | undefined {
  return lastBySession.get(sessionId);
}

export function clearAssembledTurn(sessionId: string): void {
  lastBySession.delete(sessionId);
}

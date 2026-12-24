import type { BackgroundController, BackgroundMoveCause } from "@/kernel/std/types/events.ts";

/**
 * How long a foreground call runs before its row shows its elapsed time and
 * progress and offers the background key. Until then a shell command is not yet
 * the key's to move.
 */
export const FOREGROUND_PROGRESS_THRESHOLD_MS = 2_000;

/** Whether a call that started at `startedAt` has run past the progress threshold. */
export function pastProgressThreshold(startedAt: number | undefined): boolean {
  return startedAt !== undefined && Date.now() - startedAt >= FOREGROUND_PROGRESS_THRESHOLD_MS;
}

interface ControllerRegistration {
  controller: BackgroundController;
  token: symbol;
}

const map = new Map<string, ControllerRegistration>();

export function register(callId: string, controller: BackgroundController): () => void {
  const token = Symbol(callId);
  map.set(callId, { controller, token });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = map.get(callId);
    if (current?.token === token) map.delete(callId);
  };
}

export function get(callId: string): BackgroundController | undefined {
  return map.get(callId)?.controller;
}

/**
 * Whether the user's background key moves this call now: a running call of the
 * main conversation, past its permission check, free to move. A subagent's
 * calls are never the main conversation's to move.
 */
export function userCanBackground(callId: string): boolean {
  const controller = get(callId);
  if (controller === undefined || controller.isBackgrounded()) return false;
  if (controller.ownerId !== undefined || controller.hasStarted?.() === false) return false;
  return controller.canMoveNow?.() !== false;
}

/**
 * Moves the main conversation's running Agent, Bash and MCP calls to the
 * background, answering the ones it moved. A call still waiting on its
 * permission prompt stays, and a subagent's own calls are never the main
 * conversation's to move.
 */
export function backgroundMovableCalls(cause: BackgroundMoveCause = "user"): string[] {
  const moved: string[] = [];
  for (const callId of callIds()) {
    if (!userCanBackground(callId)) continue;
    get(callId)?.signal(cause);
    moved.push(callId);
  }
  return moved;
}

export function unregister(callId: string, expectedController?: BackgroundController): void {
  const current = map.get(callId);
  if (current === undefined) return;
  if (expectedController !== undefined && current.controller !== expectedController) return;
  map.delete(callId);
}

export function callIds(): string[] {
  return Array.from(map.keys());
}

export function _resetForTests(): void {
  map.clear();
}

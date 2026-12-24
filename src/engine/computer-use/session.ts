import { createWindowSession } from "@/platform/computer-use/index.ts";

interface Session {
  sessionId: string;
  controller: AbortController;
  helper: ReturnType<typeof createWindowSession>;
}
let active: Session | undefined;
export function computerUseEnabled(): boolean {
  return process.platform === "darwin" && active !== undefined;
}

export function computerUseSignal(sessionId: string): AbortSignal | undefined {
  return active?.sessionId === sessionId ? active?.controller.signal : undefined;
}

export function enableComputerUse(sessionId: string): void {
  if (process.platform !== "darwin" || !sessionId.trim()) return;
  const previous = active;
  const controller = new AbortController();
  active = { sessionId, controller, helper: createWindowSession(controller.signal) };
  previous?.controller.abort();
}
export function bindScreen(activation: AbortSignal, signal: AbortSignal) {
  if (active?.controller.signal !== activation) throw new Error("Computer Use disabled.");
  return active.helper.bind(signal);
}
export function disableComputerUse(sessionId: string): void {
  if (!active || active.sessionId !== sessionId) return;
  const previous = active;
  active = undefined;
  previous.controller.abort();
}

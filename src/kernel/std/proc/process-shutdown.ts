import { writeSync } from "node:fs";
import { deliverClaimedInterrupt } from "./interrupt-claim.ts";
import { forceStopProcessGroups, stopAllProcessGroups } from "./process-groups/index.ts";

type ShutdownHandler = () => void | Promise<void>;
const shutdownHandlers = new Set<ShutdownHandler>();
const terminalRestorers = new Set<() => void>();
let composeFarewell: (() => string | null) | undefined;
const SHUTDOWN_LIMIT_MS = 2_000;
let signalHandlersInstalled = false;
let pendingShutdown: Promise<void> | undefined;
let exiting = false;

export function registerTerminalRestorer(restore: () => void): void {
  terminalRestorers.add(restore);
  installProcessSignalHandlers();
}

/**
 * What the process leaves on the terminal when it ends, whatever ends it. Written once,
 * as soon as the terminal is restored and before anything is stopped or saved, so a slow
 * or killed teardown still leaves it on screen.
 */
export function setShutdownFarewell(compose: () => string | null): void {
  composeFarewell = compose;
}

function writeFarewell(): void {
  const compose = composeFarewell;
  composeFarewell = undefined;
  try {
    const text = compose?.();
    if (text) writeSync(1, text);
  } catch {}
}

export function installProcessSignalHandlers(handler?: ShutdownHandler): void {
  if (handler) shutdownHandlers.add(handler);
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  process.on("SIGINT", () => {
    if (!deliverClaimedInterrupt()) void requestProcessExit(130);
  });
  process.on("SIGTERM", () => void requestProcessExit(143));
  process.on("SIGHUP", () => void requestProcessExit(129));
  process.on("uncaughtException", (error) => {
    console.error("Uncaught exception:", error);
    void requestProcessExit(1);
  });
  process.on("unhandledRejection", (reason: unknown) => {
    console.error("Unhandled rejection:", reason);
    void requestProcessExit(1);
  });
  process.on("beforeExit", () => void shutdown());
  if (process.platform === "darwin" && process.stdin.isTTY) {
    const terminalWatch = setInterval(() => {
      if (!process.stdout.writable || !process.stdin.readable) void requestProcessExit(129);
    }, 1_000);
    terminalWatch.unref();
  }
}

export function processShutdownStarted(): boolean {
  return exiting || pendingShutdown !== undefined;
}

export function shutdown(): Promise<void> {
  if (pendingShutdown) return pendingShutdown;
  for (const restore of terminalRestorers) {
    try {
      restore();
    } catch (error) {
      console.error("Terminal restoration failed:", error);
    }
  }
  writeFarewell();
  pendingShutdown = sweepBeforeExit();
  return pendingShutdown;
}

async function sweepBeforeExit(): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled([
        stopAllProcessGroups(),
        ...[...shutdownHandlers].map((handler) => Promise.resolve().then(handler)),
      ]),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, SHUTDOWN_LIMIT_MS);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
    forceStopProcessGroups();
  }
}

export async function requestProcessExit(status = 0): Promise<void> {
  if (exiting) return;
  exiting = true;
  const deadline = setTimeout(() => {
    forceStopProcessGroups();
    process.exit(status);
  }, SHUTDOWN_LIMIT_MS);
  await shutdown();
  clearTimeout(deadline);
  process.exit(status);
}

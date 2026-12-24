import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "@/engine/session/index.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ScreeningFingerprint } from "@/store/queue-store/index.ts";
import type { PromptHookGate } from "@/ui/app/dispatch/prompt-hook-gate.ts";
import type { ActiveTurnDelivery } from "@/ui/app/drain/pending-input-drainer.ts";

/** Hooks that let every prompt through and add no context, as when none are configured. */
export const passingPromptHookGate: PromptHookGate = async (_text, run) => {
  await run([]);
  return true;
};

/** What screens a prompt in these fixtures: no hooks, the default permission mode. */
export const readFixtureScreening = (): ScreeningFingerprint => ({
  hooks: "[]",
  permissionMode: "default",
});

/** A running turn's delivery context over a session written to a disposable home. */
export function activeDeliveryFixture(name: string): {
  delivery: ActiveTurnDelivery;
  /** Holds every later write on the session file until the returned release runs. */
  holdWrites: () => () => void;
  /** Resolves once every write queued so far on the session file has landed. */
  settledWrites: () => Promise<void>;
  dispose: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), `${name}-`));
  const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  const session = new Session(name, root);
  const sessionPath = sessionPathForCwd(root, session.id);
  return {
    delivery: {
      session,
      turnState: {
        provider: "anthropic",
        model: "claude-sonnet-5",
        effort: "high",
        fastMode: false,
        permissionMode: "default",
        multiProvider: false,
      },
      settleLiveReply: async () => {},
      isCurrent: () => true,
    },
    holdWrites: () => {
      const barrier = Promise.withResolvers<void>();
      void enqueueWrite(sessionPath, () => barrier.promise);
      return () => barrier.resolve();
    },
    settledWrites: () => enqueueWrite(sessionPath, async () => {}),
    dispose: () => {
      if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
      removeScratch(root);
    },
  };
}

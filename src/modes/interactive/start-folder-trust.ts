import { applyFolderContent } from "@/engine/folder-trust/apply.ts";
import type { Agent } from "@/engine/queue/index.ts";
import type { Session } from "@/engine/session/index.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { isFolderContentHeld } from "@/kernel/config/project-trust.ts";
import { fireConfiguredHooks } from "@/kernel/hooks/handler.ts";
import { getRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { keepFolderTrust } from "@/ui/app/folder-trust-prompt.ts";

/** A terminal session started in a folder nobody has trusted asks before anything of the folder's applies. */
export function asksFolderTrustAtStart(cwd: string): boolean {
  return getRuntimeKind() === "interactive" && isFolderContentHeld(cwd);
}

export async function fireSessionStartHooks(
  config: UserConfig,
  session: Pick<Session, "id" | "cwd">,
  source: "startup" | "resume",
): Promise<void> {
  await fireConfiguredHooks(config, "sessionStart", {
    kind: "sessionStart",
    ctx: { sessionId: session.id, cwd: session.cwd, source },
  });
}

/**
 * Saves the yes given at start and starts putting the folder's configuration in
 * force. The handle's promise settles with that configuration once the folder's
 * plugins and servers have loaded too, which nothing at start waits for; `notices`
 * says when the yes could be kept for this session only.
 */
export async function trustStartFolder(
  agent: Pick<Agent, "updateConfig">,
  cwd: string,
): Promise<{ loaded: Promise<UserConfig>; notices: string[] }> {
  const unsaved = await keepFolderTrust(cwd);
  return {
    loaded: applyFolderContent(agent, cwd),
    notices: unsaved === null ? [] : [unsaved],
  };
}

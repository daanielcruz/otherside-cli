import type { Agent } from "@/engine/queue/index.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { pendingProjectMcpServers } from "@/kernel/mcp/config.ts";
import { isProviderId } from "@/kernel/std/types/provider-ids.ts";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import type { StringViewDispatch } from "@/ui/app/dispatch/string-view-dispatch.ts";
import { askAboutExternalImports } from "@/ui/app/external-imports-prompt.ts";
import { askFolderTrust } from "@/ui/app/folder-trust-prompt.ts";
import { askMcpApproval, keepMcpApproval } from "@/ui/app/mcp-approval-prompt.ts";
import { openLoginOverlay } from "@/ui/app/string-view-root.ts";
import type { FolderTrustAnswer } from "@/ui/panels/folder-trust/string-view.ts";
import { trustStartFolder } from "./start-folder-trust.ts";

export interface StartupQuestionsInput {
  agent: Pick<Agent, "updateConfig">;
  turnDispatch: StringViewDispatch;
  cfg: Pick<UserConfig, "theme">;
  cwd: string;
  provider: string;
  /** The session starts on a provider it cannot use until someone signs in to it. */
  startsSignedOut: boolean;
  /** The provider the session starts on is the one this launch's flags named. */
  providerNamedAtLaunch: boolean;
  /** The start folder is not trusted yet. */
  asksFolderTrust: boolean;
}

/**
 * How the launch's questions ended: the session leaving with its exit status, or
 * starting, where `folderLoaded` settles once a newly trusted folder has fully
 * loaded and `notices` are rows for the transcript.
 */
export type StartupOutcome =
  | { started: false; exitStatus: number }
  | { started: true; folderLoaded: Promise<UserConfig> | null; notices: string[] };

const LEFT = Symbol("left");

/** Esc steps away from the folder question; refusing it, leaving with the exit key, or closing the view is a failed start. */
const EXIT_STATUS_BY_ANSWER: Readonly<
  Record<Exclude<FolderTrustAnswer, "trust"> | typeof LEFT, number>
> = {
  cancel: 0,
  refuse: 1,
  quit: 1,
  [LEFT]: 1,
};

/**
 * Everything a launch asks before its prompt takes a key, one question at a time:
 * the theme on a first launch; sign-in when the session's provider cannot be used
 * yet, on that provider's own screen when this launch named it; whether the start
 * folder is trusted; which of the servers its `.mcp.json` declares, never answered
 * for, may run; then whether the folder's instructions may import files from
 * outside it. No question waits on anything the session loads: a trusted folder
 * starts applying the moment it is trusted and keeps loading its plugins and
 * servers behind the questions that follow. The session does not start when the
 * folder is refused, or when the view closes before the folder was trusted.
 */
export async function askStartupQuestions(
  input: StartupQuestionsInput,
  viewClosed: Promise<void>,
): Promise<StartupOutcome> {
  const left: Promise<typeof LEFT> = viewClosed.then(() => LEFT);
  const answered = <T>(question: Promise<T>): Promise<Awaited<T> | typeof LEFT> =>
    Promise.race([question, left]);
  const leftEarly: StartupOutcome = {
    started: false,
    exitStatus: input.asksFolderTrust ? EXIT_STATUS_BY_ANSWER[LEFT] : 0,
  };

  if (input.cfg.theme === undefined) {
    if ((await answered(untilClosed(() => overlayStack.open("theme")))) === LEFT) return leftEarly;
  }
  if (input.startsSignedOut) {
    const named =
      input.providerNamedAtLaunch && isProviderId(input.provider) ? input.provider : undefined;
    const signIn = untilClosed(() => openLoginOverlay(input.turnDispatch, named));
    if ((await answered(signIn)) === LEFT) return leftEarly;
  }
  let folderLoaded: Promise<UserConfig> | null = null;
  let notices: string[] = [];
  if (input.asksFolderTrust) {
    const answer = await answered(askFolderTrust(input.cwd, "start"));
    if (answer !== "trust") return { started: false, exitStatus: EXIT_STATUS_BY_ANSWER[answer] };
    ({ loaded: folderLoaded, notices } = await trustStartFolder(input.agent, input.cwd));
  }
  const servers = await pendingProjectMcpServers(input.cwd).catch(() => []);
  if (servers.length > 0) {
    const choice = await answered(askMcpApproval(servers));
    if (choice === LEFT) return { started: false, exitStatus: 0 };
    const unsaved = choice === null ? null : await keepMcpApproval(input.cwd, choice);
    if (unsaved !== null) notices = [...notices, unsaved];
  }
  await answered(askAboutExternalImports(input.cwd).catch(() => {}));
  return { started: true, folderLoaded, notices };
}

/** Opens a panel and resolves once that panel, not merely the one on top, has closed. */
function untilClosed(open: () => void): Promise<void> {
  open();
  const opened = overlayStore.getState().openStack.at(-1);
  const isOpen = (): boolean =>
    opened !== undefined && overlayStore.getState().openStack.includes(opened);
  return new Promise((resolve) => {
    if (!isOpen()) {
      resolve();
      return;
    }
    const unsubscribe = overlayStore.subscribe(() => {
      if (isOpen()) return;
      unsubscribe();
      resolve();
    });
  });
}

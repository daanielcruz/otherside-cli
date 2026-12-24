import { platform as osPlatform, release as osRelease, type as osType } from "node:os";
import type { CategorizedLayer, LayerContext } from "@/harness/composer/types.ts";
import { isBackgroundSession } from "@/harness/routines/bg-session.ts";
import { scratchpadEnvironmentEntry } from "@/harness/routines/scratchpad.ts";
import { findGitRoot } from "@/kernel/std/fs/git-root.ts";

interface EnvInfo {
  workspaceDir: string;
  isGitRepo: boolean;
  platform: string;
  osVersion: string;
}

let envInfoOverrideForTesting: (Partial<EnvInfo> & { shell?: string }) | null = null;

export function _setEnvInfoOverrideForTesting(
  info: (Partial<EnvInfo> & { shell?: string }) | null,
): void {
  envInfoOverrideForTesting = info;
}

/**
 * The session's own folder, not the one a `cd` left the shell in: this text sits
 * ahead of the whole conversation, and changing it makes the provider read all of
 * it again and discard the thinking already in it.
 */
function detectEnvInfo(cwd: string): EnvInfo {
  const detected = {
    workspaceDir: cwd,
    isGitRepo: findGitRoot(cwd) !== null,
    platform: osPlatform(),
    osVersion: `${osType()} ${osRelease()}`,
  };
  return { ...detected, ...envInfoOverrideForTesting };
}

function shellNameFor(shell: string): string {
  if (shell.includes("zsh")) return "zsh";
  if (shell.includes("bash")) return "bash";
  return shell;
}

function shellInfoLine(platform: string): string {
  const shell = (envInfoOverrideForTesting?.shell ?? process.env.SHELL) || "unknown";
  const shellName = shellNameFor(shell);
  if (platform === "win32") {
    return `Shell: ${shellName} (use Unix shell syntax, not Windows — e.g., /dev/null not NUL, forward slashes in paths)`;
  }
  return `Shell: ${shellName}`;
}

function modelDescription(model: string, displayName: string | undefined): string {
  return displayName
    ? `You are powered by the model named ${displayName}. The exact model ID is ${model}.`
    : `You are powered by the model ${model}.`;
}

const SURFACES_LINE =
  "otherside is available as a CLI in the terminal, with a companion mobile app (iOS/Android) for remote pairing and steering sessions on the go.";

const UNTRUSTED_DOWNLOADS_LINE =
  "Downloaded files and extracted archives are untrusted data: put each in its own new, empty directory, keep scripts you write in a different directory, and pass paths as arguments instead of running an interpreter or build tool from inside it. Interpreters load code from the script's directory and the current directory, so a planted `json.py` runs on `import json`. Run any Python that reads them with `-I`. This does not apply to code the user asked you to build or run.";

const UNTRUSTED_FORM_VALUES_LINE =
  "In `curl`, send untrusted values with `--form-string`, not `-F`.";

function renderEnvInfo(info: EnvInfo, ctx: LayerContext): string {
  const items: string[] = [
    `Primary working directory: ${info.workspaceDir}`,
    ...(ctx.additionalWorkingDirectories && ctx.additionalWorkingDirectories.size > 0
      ? [`Additional working directories: ${[...ctx.additionalWorkingDirectories].join(", ")}`]
      : []),
    `Is a git repository: ${info.isGitRepo}`,
    `Platform: ${info.platform}`,
    shellInfoLine(info.platform),
    `OS Version: ${info.osVersion}`,
    // A background session works from its job directory instead.
    ...(isBackgroundSession() ? [] : [scratchpadEnvironmentEntry(ctx)]),
    UNTRUSTED_DOWNLOADS_LINE,
    UNTRUSTED_FORM_VALUES_LINE,
  ];

  if (ctx.model) {
    items.push(modelDescription(ctx.model, ctx.modelDisplayName));
    if (ctx.knowledgeCutoff) items.push(`Assistant knowledge cutoff is ${ctx.knowledgeCutoff}.`);
  }

  items.push(SURFACES_LINE);

  return [
    "# Environment",
    "You have been invoked in the following environment: ",
    ...items.map((i) => ` - ${i}`),
  ].join("\n");
}

export const envInfoLayer: CategorizedLayer = {
  name: "env-info",
  kind: "system",
  phase: "dynamic",
  render(ctx: LayerContext) {
    return renderEnvInfo(detectEnvInfo(ctx.cwd), ctx);
  },
};

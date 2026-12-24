import type { SlashCommand } from "@/commands/catalog.ts";
import type { SlashContext, SlashResult } from "@/commands/types.ts";
import { applyFolderContent } from "@/engine/folder-trust/apply.ts";
import { pathIsDirectory, relocateSession } from "@/engine/session/relocate-cwd.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { isPathTrusted } from "@/kernel/config/project-trust.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import { announceProjectMoved } from "@/kernel/config/settings-watch.ts";
import { startSettingsWatch } from "@/kernel/hooks/config-change.ts";
import { fireConfiguredHooks } from "@/kernel/hooks/handler.ts";
import { cdRuleDenialMessage, evaluateCdPermission } from "@/kernel/permissions/cd.ts";
import { expandPath } from "@/kernel/std/fs/expand-path.ts";
import { canonicalizeCwd } from "@/kernel/std/fs/paths.ts";
import { askFolderTrust, keepFolderTrust } from "@/ui/app/folder-trust-prompt.ts";

export type CdTargetValidation =
  | { result: "ok"; directory: string }
  | { result: "same"; directory: string }
  | { result: "not_found"; path: string }
  | { result: "not_a_directory"; path: string; parent: string }
  | {
      result: "blocked_by_rule";
      directory: string;
      check: Exclude<ReturnType<typeof evaluateCdPermission>, { result: "allowed" }>;
    };

export async function validateCdTarget(
  inputPath: string,
  baseCwd: string,
): Promise<CdTargetValidation> {
  const targetPath = expandPath(inputPath, baseCwd);
  const checked = await pathIsDirectory(targetPath);
  if (!checked.ok) {
    if (checked.reason === "not_a_directory") {
      return {
        result: "not_a_directory",
        path: checked.path,
        parent: checked.parent ?? targetPath,
      };
    }
    return { result: "not_found", path: checked.path };
  }

  const canonicalPath = checked.canonical;
  const baseCanonical = canonicalizeCwd(baseCwd).normalize("NFC");
  if (canonicalPath === baseCanonical) {
    return { result: "same", directory: canonicalPath };
  }

  const permissionResult = evaluateCdPermission(
    { requestedPath: targetPath, canonicalPath },
    { baseCwd },
  );
  if (permissionResult.result !== "allowed") {
    return { result: "blocked_by_rule", directory: canonicalPath, check: permissionResult };
  }
  return { result: "ok", directory: canonicalPath };
}

function feedbackResult(cmd: SlashCommand, message: string): SlashResult {
  return { kind: "instant", command: cmd, feedback: message };
}

/**
 * After a move, everything a project contributes comes from the new directory:
 * its settings (permission rules, hooks) resolve again under the launch flags,
 * the settings watch follows them, and its skills, agents, plugins, and MCP
 * servers load afresh.
 */
async function rehomeProject(ctx: SlashContext, dir: string): Promise<UserConfig> {
  const config = await applyFolderContent(ctx.agent, dir);
  startSettingsWatch(config, ctx.session.id, dir);
  announceProjectMoved(dir);
  return config;
}

export async function handleCd(
  cmd: SlashCommand,
  args: string,
  ctx: SlashContext,
): Promise<SlashResult> {
  const pathStr = args.trim();
  if (!pathStr) {
    return feedbackResult(cmd, "Usage: /cd <path>");
  }

  const baseCwd = ctx.session.cwd;
  const target = await validateCdTarget(pathStr, baseCwd);
  switch (target.result) {
    case "not_found":
      return feedbackResult(cmd, `Couldn't find a directory at ${target.path}.`);
    case "not_a_directory":
      return feedbackResult(
        cmd,
        `${target.path} is not a directory. Did you mean ${target.parent}?`,
      );
    case "same":
      return feedbackResult(cmd, `Already in ${target.directory}.`);
    case "blocked_by_rule":
      return feedbackResult(cmd, cdRuleDenialMessage(target.directory, target.check));
  }

  const finalPath = target.directory;

  let unsavedTrust: string | null = null;
  if (!isPathTrusted(finalPath)) {
    if ((await askFolderTrust(finalPath, "move")) !== "trust") {
      return feedbackResult(cmd, `Staying in ${ctx.session.cwd}`);
    }
    unsavedTrust = await keepFolderTrust(finalPath);
  }

  try {
    const { modelMessage } = await relocateSession(ctx.session, finalPath, "cd_command");
    let config = ctx.config ?? resolveConfig(finalPath);
    try {
      config = await rehomeProject(ctx, finalPath);
    } catch {
      // The move already stands; a project that fails to load keeps the config in force.
    }
    await fireConfiguredHooks(config, "cwdChanged", {
      kind: "cwdChanged",
      ctx: {
        oldCwd: baseCwd,
        newCwd: finalPath,
        sessionId: ctx.session.id,
        cwd: finalPath,
      },
    });
    try {
      ctx.agent.pushInjection(modelMessage);
    } catch {
      // Injection is best-effort; the cwd change still stands.
    }
    const moved = `Moved to ${finalPath}`;
    return feedbackResult(cmd, unsavedTrust === null ? moved : `${moved}\n${unsavedTrust}`);
  } catch {
    return feedbackResult(
      cmd,
      `Couldn't move to ${finalPath} — the directory may no longer exist, or the session couldn't be moved. Staying in ${ctx.session.cwd}.`,
    );
  }
}

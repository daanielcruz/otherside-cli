import { existsSync } from "node:fs";
import type { SlashCommand } from "@/commands/catalog.ts";
import type { SlashContext, SlashResult } from "@/commands/types.ts";
import {
  type DesktopLaunchDeps,
  openDirectory,
  openInVsCode,
} from "@/kernel/std/desktop-launch.ts";
import { expandPath } from "@/kernel/std/fs/expand-path.ts";

function resolveTarget(args: string, cwd: string): string {
  const trimmed = args.trim();
  return trimmed ? expandPath(trimmed, cwd) : cwd;
}

export async function handleOpen(
  cmd: SlashCommand,
  args: string,
  ctx: SlashContext,
  deps?: DesktopLaunchDeps,
): Promise<SlashResult> {
  const target = resolveTarget(args, ctx.session.cwd);
  const exists = deps?.exists ?? existsSync;
  if (!exists(target)) {
    return { kind: "instant", command: cmd, feedback: `Couldn't find ${target}.` };
  }
  const result = await openDirectory(target, deps);
  return {
    kind: "instant",
    command: cmd,
    feedback: result.ok ? `Opened ${target}` : `Couldn't open ${target}: ${result.error}`,
  };
}

export async function handleCode(
  cmd: SlashCommand,
  args: string,
  ctx: SlashContext,
  deps?: DesktopLaunchDeps,
): Promise<SlashResult> {
  const target = resolveTarget(args, ctx.session.cwd);
  const exists = deps?.exists ?? existsSync;
  if (!exists(target)) {
    return { kind: "instant", command: cmd, feedback: `Couldn't find ${target}.` };
  }
  const result = await openInVsCode(target, deps);
  return {
    kind: "instant",
    command: cmd,
    feedback: result.ok
      ? `Opened ${target} in VS Code`
      : `Couldn't open ${target} in VS Code: ${result.error}`,
  };
}

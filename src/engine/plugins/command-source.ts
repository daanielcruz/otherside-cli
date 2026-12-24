import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { cp } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import type { MarketplaceManifest, PluginSource } from "./marketplace-manifest.ts";

export interface ShownPluginCommand {
  kind: "command_source";
  pluginId: string;
  command: string;
  mode: "copy" | "link";
  catalogRevision: string;
  sha256: string;
}
export function describePluginCommand(
  pluginId: string,
  source: PluginSource,
  manifest: MarketplaceManifest,
): ShownPluginCommand | undefined {
  if (typeof source === "string" || source.source !== "command") return undefined;
  const mode = source.mode ?? "copy";
  const catalogRevision = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
  const sha256 = createHash("sha256")
    .update(JSON.stringify(["command_source", pluginId, source.command, mode, catalogRevision]))
    .digest("hex");
  return {
    kind: "command_source",
    pluginId,
    command: source.command,
    mode,
    catalogRevision,
    sha256,
  };
}

export async function materializeCommandPlugin(
  source: Extract<PluginSource, { source: "command" }>,
  destination: string,
): Promise<void> {
  if (source.mode === "link")
    throw new Error(
      "Command source mode 'link' is not supported by Otherside's retained versioned payloads; use mode 'copy'.",
    );
  const { stdout: output } = await promisify(execFile)(
    process.platform === "win32" ? "cmd.exe" : "/bin/sh",
    process.platform === "win32"
      ? ["/d", "/s", "/c", `"${source.command}"`]
      : ["-c", source.command],
    {
      cwd: homedir(),
      encoding: "utf8",
      windowsVerbatimArguments: process.platform === "win32",
      timeout: (source.timeout ?? 60) * 1000,
      maxBuffer: 1024 * 1024,
    },
  );
  const path = output.replace(/\r?\n$/, "");
  if (
    !path ||
    /[\r\n\x00]/.test(path) ||
    !isAbsolute(path) ||
    !existsSync(path) ||
    !statSync(path).isDirectory()
  )
    throw new Error(
      "Plugin install command must print exactly one absolute directory path and exit 0",
    );
  await cp(path, destination, { recursive: true });
}

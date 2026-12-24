import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { withFileLockSync } from "@/kernel/std/fs/file-lock.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import type { PluginInstallScope } from "./identity.ts";
import type { InstallResult } from "./install.ts";
import { encodePluginPathSegment, lookupPluginInstallation } from "./installations.ts";
import { loadPluginFromDirectory } from "./loader.ts";
import { installMarketplacePlugin } from "./marketplace-install.ts";
import { addKnownMarketplace } from "./marketplaces-store.ts";
import { unpackNpmArchive } from "./npm-source.ts";

interface NpmMetadata {
  package: string;
  registry?: string;
}
function metadataPath(name: string): string {
  return join(configRoot(), "plugins", "npm", `${encodePluginPathSegment(name)}.json`);
}

/** npm pack downloads only: lifecycle scripts are never run on install or update. */
export async function installNpmPlugin(
  packageName: string,
  scope: PluginInstallScope,
  options: {
    registry?: string | undefined;
    config?: readonly string[] | undefined;
    updateName?: string;
  } = {},
): Promise<InstallResult> {
  if (options.registry) {
    const url = new URL(options.registry);
    if (url.protocol !== "http:" && url.protocol !== "https:")
      return { success: false, message: "Registry must be an http(s) URL" };
  }
  const root = join(configRoot(), "plugins", "npm");
  mkdirSync(root, { recursive: true });
  const staging = mkdtempSync(join(root, ".pack-"));
  try {
    const command = [
      "npm",
      "pack",
      "--ignore-scripts",
      "--json",
      "--pack-destination",
      staging,
      ...(options.registry ? ["--registry", options.registry] : []),
      "--",
      packageName,
    ];
    const child = Bun.spawn(command, {
      cwd: staging,
      env: {
        ...process.env,
        npm_config_ignore_scripts: "true",
        npm_config_audit: "false",
        npm_config_fund: "false",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (status !== 0)
      return { success: false, message: `Failed to download npm plugin: ${stderr.trim()}` };
    const packed: unknown = JSON.parse(stdout);
    const item = Array.isArray(packed) ? packed[0] : undefined;
    if (!isRecord(item) || typeof item.filename !== "string")
      throw new Error("npm pack returned no archive filename");
    const archive = resolve(staging, item.filename);
    if (!archive.startsWith(`${staging}${sep}`) || !existsSync(archive))
      throw new Error("npm pack returned an unsafe archive filename");
    const unpacked = join(staging, "unpacked");
    await unpackNpmArchive(archive, unpacked);
    const payload = join(unpacked, "package");
    const plugin = loadPluginFromDirectory(payload, "npm", { requireManifest: true });
    if (!plugin) throw new Error("npm package is not a valid plugin");
    if (options.updateName && plugin.name !== options.updateName)
      throw new Error("npm plugin changed its manifest name");
    const sourceRoot = join(root, "sources");
    mkdirSync(sourceRoot, { recursive: true });
    const source = join(sourceRoot, encodePluginPathSegment(plugin.name));
    const backup = join(staging, "previous");
    if (existsSync(source)) renameSync(source, backup);
    renameSync(payload, source);
    const catalogPath = join(root, ".claude-plugin", "marketplace.json");
    mkdirSync(join(root, ".claude-plugin"), { recursive: true });
    withFileLockSync(catalogPath, () => {
      const raw: unknown = existsSync(catalogPath)
        ? JSON.parse(readFileSync(catalogPath, "utf8"))
        : { name: "npm", plugins: [] };
      if (!isRecord(raw) || !Array.isArray(raw.plugins))
        throw new Error("Invalid npm plugin catalog");
      const plugins = raw.plugins.filter((entry) => !isRecord(entry) || entry.name !== plugin.name);
      plugins.push({
        name: plugin.name,
        source: `./sources/${encodePluginPathSegment(plugin.name)}`,
      });
      atomicWriteFileSync(
        catalogPath,
        `${JSON.stringify({ name: "npm", owner: { name: "npm" }, plugins }, null, 2)}\n`,
      );
    });
    addKnownMarketplace({
      name: "npm",
      source: root,
      sourceType: "file",
      installLocation: root,
      lastUpdated: new Date().toISOString(),
      synthetic: true,
    });
    const previous = options.updateName
      ? lookupPluginInstallation(`${plugin.name}@npm`, { scope })
      : undefined;
    const result = await installMarketplacePlugin(
      "npm",
      plugin.name,
      scope,
      previous?.ok ? previous.installation.installationId : undefined,
      { config: options.config },
    );
    if (!result.success) {
      rmSync(source, { recursive: true, force: true });
      if (existsSync(backup)) renameSync(backup, source);
      return result;
    }
    const metadata: NpmMetadata = {
      package: packageName,
      ...(options.registry ? { registry: options.registry } : {}),
    };
    atomicWriteFileSync(metadataPath(plugin.name), `${JSON.stringify(metadata)}\n`);
    return result;
  } catch (cause) {
    return {
      success: false,
      message: `Failed to install npm plugin: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export async function updateNpmPlugin(
  name: string,
  scope: PluginInstallScope,
): Promise<InstallResult> {
  const path = metadataPath(name);
  if (!existsSync(path))
    return { success: false, message: `npm install source is missing for ${name}` };
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(raw) || typeof raw.package !== "string")
    return { success: false, message: `Invalid npm install source for ${name}` };
  return installNpmPlugin(raw.package, scope, {
    ...(typeof raw.registry === "string" ? { registry: raw.registry } : {}),
    updateName: name,
  });
}

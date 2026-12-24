import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { isRecord } from "@/kernel/std/value-guards.ts";

const execute = promisify(execFile);

export async function unpackNpmArchive(archive: string, destination: string): Promise<void> {
  const { stdout: listing } = await execute("tar", ["-tzf", archive], { encoding: "utf8" });
  const names = listing.trim().split("\n");
  if (names.some((name) => isAbsolute(name) || name.split(/[\\/]/).includes("..")))
    throw new Error("npm archive contains an unsafe path");
  const { stdout: details } = await execute("tar", ["-tvzf", archive], { encoding: "utf8" });
  if (details.split("\n").some((line) => /^[lh]/.test(line)))
    throw new Error("npm archive contains links; refusing extraction");
  await mkdir(destination, { recursive: true });
  await execute("tar", [
    "-xzf",
    archive,
    "-C",
    destination,
    "--no-same-owner",
    "--no-same-permissions",
  ]);
}

export async function materializeNpmSource(
  source: { package: string; version?: string; registry?: string },
  destination: string,
): Promise<void> {
  const staging = await mkdtemp(join(dirname(destination), ".npm-source-"));
  try {
    const spec = source.version ? `${source.package}@${source.version}` : source.package;
    const { stdout } = await execute(
      "npm",
      [
        "pack",
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        staging,
        "--fetch-retries=0",
        "--fetch-timeout=120000",
        ...(source.registry ? ["--registry", source.registry] : []),
        "--",
        spec,
      ],
      {
        encoding: "utf8",
        timeout: 150_000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, npm_config_ignore_scripts: "true", npm_config_audit: "false" },
      },
    );
    const packed: unknown = JSON.parse(stdout);
    const item = Array.isArray(packed) ? packed[0] : undefined;
    if (!isRecord(item) || typeof item.filename !== "string")
      throw new Error("npm pack returned no archive filename");
    const archive = resolve(staging, item.filename);
    if (!archive.startsWith(`${staging}${sep}`) || !existsSync(archive))
      throw new Error("npm pack returned an unsafe archive filename");
    const unpacked = join(staging, "unpacked");
    await unpackNpmArchive(archive, unpacked);
    await rename(join(unpacked, "package"), destination);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

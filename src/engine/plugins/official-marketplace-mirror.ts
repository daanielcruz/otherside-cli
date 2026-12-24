import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { withFileLock } from "@/kernel/std/fs/file-lock.ts";
import { parseMarketplaceManifest } from "./marketplace-manifest.ts";
import { isRecord } from "./settings.ts";
import { readZipEntries } from "./zip-archive.ts";

export const OFFICIAL_MARKETPLACE_MIRROR_URL =
  "https://downloads.claude.ai/claude-code-releases/plugins/claude-plugins-official";
/** Archive paths are rooted here; a local install strips it. */
const ARCHIVE_PREFIX = "marketplaces/claude-plugins-official/";
const SHA_SENTINEL = ".gcs-sha";
const INSTALL_LOCK_TARGET = "claude-plugins-official.install";
const LATEST_TIMEOUT_MS = 10_000;
const ARCHIVE_TIMEOUT_MS = 60_000;
/** Only the latest pointer's commit SHA may name the archive URL and the sentinel. */
const COMMIT_SHA = /^[0-9a-f]{7,64}$/;
/**
 * The archive is a few megabytes; the cap stays well below the extracted-size
 * limit while refusing a body that would have to be held whole in memory.
 */
export const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const EXECUTE_BITS = 0o111;
const PLAIN_FILE_MODE = 0o644;
const EXECUTABLE_FILE_MODE = 0o755;

export type MirrorFetch = (url: string, init: { signal: AbortSignal }) => Promise<Response>;

async function fetchOk(fetchImpl: MirrorFetch, url: string, timeoutMs: number): Promise<Response> {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return response;
}

/** Reads a response body, refusing it once it passes `maxBytes`. */
async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes)
    throw new Error(`archive is ${declared} bytes, over the ${maxBytes} byte cap`);
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`archive exceeds the ${maxBytes} byte cap`);
    }
    chunks.push(value);
  }
  const body = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

const MANIFEST_CANDIDATES = [join(".claude-plugin", "marketplace.json"), "marketplace.json"];

function isStrictChild(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function hasValidMarketplaceManifest(dir: string): Promise<boolean> {
  for (const rel of MANIFEST_CANDIDATES) {
    try {
      const raw: unknown = JSON.parse(await readFile(join(dir, rel), "utf8"));
      const parsed = parseMarketplaceManifest(raw);
      if (
        parsed &&
        isRecord(raw) &&
        Array.isArray(raw.plugins) &&
        parsed.plugins.length === raw.plugins.length
      ) {
        return true;
      }
    } catch {}
  }
  return false;
}

export const INSTALL_IN_PROGRESS = Symbol("official marketplace install in progress");

/**
 * Runs `install` while holding the cross-process lock on the official marketplace
 * install. Two sessions started together must not both write the checkout; the
 * one that finds the lock held gets INSTALL_IN_PROGRESS without waiting.
 */
export async function withOfficialInstallLock<T>(
  marketplacesDir: string,
  install: () => Promise<T>,
): Promise<T | typeof INSTALL_IN_PROGRESS> {
  let acquired = false;
  try {
    return await withFileLock(
      join(marketplacesDir, INSTALL_LOCK_TARGET),
      () => {
        acquired = true;
        return install();
      },
      { maxWaitMs: 0 },
    );
  } catch (error) {
    if (!acquired) return INSTALL_IN_PROGRESS;
    throw error;
  }
}

async function extractArchive(archive: Uint8Array, staging: string): Promise<void> {
  const entries = await readZipEntries(archive);
  for (const [archivePath, entry] of entries) {
    if (!archivePath.startsWith(ARCHIVE_PREFIX)) continue;
    const relativePath = archivePath.slice(ARCHIVE_PREFIX.length);
    if (!relativePath || relativePath.endsWith("/")) continue;
    const dest = join(staging, relativePath);
    await mkdir(dirname(dest), { recursive: true });
    // An archive may only say whether a file runs: hook scripts keep their
    // execute bit, but no write-for-others or setuid bits come from the mirror.
    const mode = entry.mode & EXECUTE_BITS ? EXECUTABLE_FILE_MODE : PLAIN_FILE_MODE;
    await writeFile(dest, entry.data, { mode });
    // The create mode is already narrowed by the umask; chmod only widens it to the exact mode.
    await chmod(dest, mode).catch(() => {});
  }
}

/**
 * Moves the old install aside, then puts the fully staged directory, sentinel
 * included, in place with one rename. A rename never lands on a non-empty
 * directory, so a concurrent writer fails here instead of merging files.
 */
async function swapIntoPlace(staging: string, installLocation: string): Promise<void> {
  const backup = `${installLocation}.backup-${crypto.randomUUID()}`;
  let backedUp = false;
  try {
    await rename(installLocation, backup);
    backedUp = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    await rename(staging, installLocation);
  } catch (error) {
    if (backedUp) await rename(backup, installLocation).catch(() => {});
    throw error;
  }
  await rm(backup, { recursive: true, force: true }).catch(() => {});
}

/**
 * Downloads the official marketplace from its mirror into `installLocation`.
 * The `latest` pointer names a content SHA; a matching sentinel in the install
 * means the checkout is current and nothing is downloaded. A new archive is
 * extracted into a staging directory of its own and swapped in, so a crash or a
 * concurrent install never leaves a half-written or mixed checkout. Callers that
 * may race another session hold withOfficialInstallLock around it.
 *
 * @returns the installed SHA (also when already current), or null on any failure
 */
export async function fetchOfficialMarketplaceMirror(
  installLocation: string,
  marketplacesDir: string,
  fetchImpl: MirrorFetch = fetch,
): Promise<string | null> {
  // The swap removes `installLocation`; a corrupt registry must never aim it at or outside the cache root.
  if (!isStrictChild(marketplacesDir, installLocation)) return null;
  let staging: string | null = null;
  try {
    const latest = await fetchOk(
      fetchImpl,
      `${OFFICIAL_MARKETPLACE_MIRROR_URL}/latest`,
      LATEST_TIMEOUT_MS,
    );
    const sha = (await latest.text()).trim();
    if (!COMMIT_SHA.test(sha)) throw new Error("latest pointer is not a commit SHA");

    const installedSha = await readFile(join(installLocation, SHA_SENTINEL), "utf8").then(
      (text) => text.trim(),
      () => null,
    );
    if (installedSha === sha && (await hasValidMarketplaceManifest(installLocation))) return sha;

    const archive = await fetchOk(
      fetchImpl,
      `${OFFICIAL_MARKETPLACE_MIRROR_URL}/${sha}.zip`,
      ARCHIVE_TIMEOUT_MS,
    );
    const body = await readCapped(archive, MAX_ARCHIVE_BYTES);
    staging = await mkdtemp(`${installLocation}.staging-`);
    await extractArchive(body, staging);
    if (!(await hasValidMarketplaceManifest(staging))) {
      throw new Error("mirror archive has no valid marketplace manifest");
    }
    await writeFile(join(staging, SHA_SENTINEL), sha);
    await swapIntoPlace(staging, installLocation);
    staging = null;
    return sha;
  } catch {
    return null;
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

import {
  loadConfigSync,
  type OfficialMarketplaceInstallState,
  type OfficialMarketplaceSkipReason,
  updateConfig,
} from "@/kernel/config/config.ts";
import { isEnvTruthy } from "@/kernel/std/proc/env.ts";
import {
  cacheDirFor,
  fetchMarketplace,
  hasOfficialMarketplaceCheckout,
  marketplacesCacheDir,
} from "./marketplace.ts";
import {
  addKnownMarketplace,
  getKnownMarketplace,
  OFFICIAL_MARKETPLACE_NAME,
  OFFICIAL_MARKETPLACE_SOURCE,
} from "./marketplaces-store.ts";
import {
  fetchOfficialMarketplaceMirror,
  INSTALL_IN_PROGRESS,
  type MirrorFetch,
  withOfficialInstallLock,
} from "./official-marketplace-mirror.ts";

const HOUR_MS = 60 * 60 * 1000;
const RETRY = {
  maxAttempts: 10,
  initialDelayMs: HOUR_MS,
  backoffMultiplier: 2,
  maxDelayMs: 7 * 24 * HOUR_MS,
};
const RETRYABLE_REASONS: ReadonlySet<OfficialMarketplaceSkipReason | undefined> = new Set([
  "unknown",
  "git_unavailable",
  undefined,
]);
/** On macOS `/usr/bin/git` is a shim that exists without the developer tools behind it. */
const XCRUN_SHIM_FAILURE = "xcrun: error:";

export interface OfficialMarketplaceStartupResult {
  installed: boolean;
  skipped: boolean;
  /** `in_progress`: another session holds the install; nothing was recorded. */
  reason?: OfficialMarketplaceSkipReason | "in_progress";
}

export interface OfficialMarketplaceStartupDeps {
  fetch?: MirrorFetch;
  isGitAvailable?: () => Promise<boolean>;
  cloneWithGit?: () => Promise<void>;
  now?: () => number;
}

function retryDelayMs(retryCount: number): number {
  return Math.min(RETRY.initialDelayMs * RETRY.backoffMultiplier ** retryCount, RETRY.maxDelayMs);
}

function shouldAttempt(state: OfficialMarketplaceInstallState, now: number): boolean {
  if (!state.attempted) return true;
  if (state.installed) return !hasOfficialMarketplaceCheckout();
  if ((state.retryCount ?? 0) >= RETRY.maxAttempts) return false;
  if (state.nextRetryTime !== undefined && now < state.nextRetryTime) return false;
  return RETRYABLE_REASONS.has(state.failReason);
}

function saveState(next: OfficialMarketplaceInstallState): Promise<unknown> {
  return updateConfig((cfg) => {
    cfg.global = { ...cfg.global, officialMarketplaceInstall: next };
  });
}

const INSTALLED_STATE: OfficialMarketplaceInstallState = { attempted: true, installed: true };

function failedState(
  reason: OfficialMarketplaceSkipReason,
  previous: OfficialMarketplaceInstallState,
  now: number,
): OfficialMarketplaceInstallState {
  const retryCount = (previous.retryCount ?? 0) + 1;
  return {
    attempted: true,
    installed: false,
    failReason: reason,
    retryCount,
    lastAttemptTime: now,
    nextRetryTime: now + retryDelayMs(retryCount),
  };
}

function registerOfficialMarketplace(installLocation: string): void {
  try {
    addKnownMarketplace({
      name: OFFICIAL_MARKETPLACE_NAME,
      source: OFFICIAL_MARKETPLACE_SOURCE,
      sourceType: "github",
      installLocation,
      lastUpdated: new Date().toISOString(),
      builtIn: true,
    });
  } catch {
    // A corrupt marketplaces.json is preserved untouched; the built-in official entry remains visible.
  }
}

async function cloneOfficialWithGit(): Promise<void> {
  const known = getKnownMarketplace(OFFICIAL_MARKETPLACE_NAME);
  if (!known) throw new Error("official marketplace is not on the roster");
  const { manifest, error } = await fetchMarketplace(known);
  if (!manifest) throw new Error(error ?? "git clone failed");
  registerOfficialMarketplace(cacheDirFor(OFFICIAL_MARKETPLACE_NAME));
}

async function isGitOnPath(): Promise<boolean> {
  return Bun.which("git") !== null;
}

/**
 * Puts the official marketplace on disk once, at interactive startup. The mirror
 * archive is tried first so neither git nor the repository host is needed; git is
 * the fallback. Failures retry on later startups with exponential backoff, and
 * the opt-out env var is remembered as a permanent skip.
 */
export async function installOfficialMarketplaceOnStartup(
  deps: OfficialMarketplaceStartupDeps = {},
): Promise<OfficialMarketplaceStartupResult> {
  const now = deps.now ?? Date.now;
  const notDue = skipWhenNotDue(now());
  if (notDue) return notDue;
  // Another session may have finished while this one waited to start; the
  // recorded state is read again under the lock before anything is written.
  const outcome = await withOfficialInstallLock(
    marketplacesCacheDir(),
    async () => skipWhenNotDue(now()) ?? attemptInstall(deps, now),
  );
  return outcome === INSTALL_IN_PROGRESS
    ? { installed: false, skipped: true, reason: "in_progress" }
    : outcome;
}

function skipWhenNotDue(now: number): OfficialMarketplaceStartupResult | null {
  const previous = loadConfigSync().global?.officialMarketplaceInstall ?? {};
  if (shouldAttempt(previous, now)) return null;
  const reason = previous.installed
    ? "already_installed"
    : (previous.failReason ?? "already_attempted");
  return { installed: false, skipped: true, reason };
}

async function attemptInstall(
  deps: OfficialMarketplaceStartupDeps,
  now: () => number,
): Promise<OfficialMarketplaceStartupResult> {
  const previous = loadConfigSync().global?.officialMarketplaceInstall ?? {};
  try {
    if (isEnvTruthy(process.env.OTHERSIDE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL)) {
      await saveState({ attempted: true, installed: false, failReason: "policy_blocked" });
      return { installed: false, skipped: true, reason: "policy_blocked" };
    }
    if (hasOfficialMarketplaceCheckout()) {
      await saveState(INSTALLED_STATE);
      return { installed: false, skipped: true, reason: "already_installed" };
    }

    const installLocation = cacheDirFor(OFFICIAL_MARKETPLACE_NAME);
    const sha = await fetchOfficialMarketplaceMirror(
      installLocation,
      marketplacesCacheDir(),
      deps.fetch,
    );
    if (sha !== null) {
      registerOfficialMarketplace(installLocation);
      await saveState(INSTALLED_STATE);
      return { installed: true, skipped: false };
    }

    if (!(await (deps.isGitAvailable ?? isGitOnPath)())) {
      await saveState(failedState("git_unavailable", previous, now()));
      return { installed: false, skipped: true, reason: "git_unavailable" };
    }
    await (deps.cloneWithGit ?? cloneOfficialWithGit)();
    await saveState(INSTALLED_STATE);
    return { installed: true, skipped: false };
  } catch (error) {
    // A broken shim is git being absent; the next startup tries afresh.
    if (error instanceof Error && error.message.includes(XCRUN_SHIM_FAILURE)) {
      return { installed: false, skipped: true, reason: "git_unavailable" };
    }
    await saveState(failedState("unknown", previous, now())).catch(() => {});
    return { installed: false, skipped: true, reason: "unknown" };
  }
}

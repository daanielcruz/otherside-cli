import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ISOLATED_ENV_KEYS = ["HOME", "OTHERSIDE_CONFIG_DIR", "OTHERSIDE_REMOTE_HOME"] as const;
type IsolatedEnvKey = (typeof ISOLATED_ENV_KEYS)[number];

export interface IsolatedTestEnv {
  readonly root: string;
  readonly homeDir: string;
  readonly configDir: string;
  readonly remoteHomeDir: string;
  restore(): void;
}

export interface IsolateTestEnvOptions {
  /** Prefix passed to `mkdtempSync(join(tmpdir(), prefix))`. */
  prefix?: string;
  /** Existing root directory to isolate into; callers retain ownership of its cleanup. */
  root?: string;
  /** Explicit value for `HOME` (defaults to `root`). */
  homeDir?: string;
  /** Explicit value for `OTHERSIDE_CONFIG_DIR` (defaults to `join(homeDir, ".otherside")`). */
  configDir?: string;
  /** Explicit value for `OTHERSIDE_REMOTE_HOME` (defaults to `configDir`). */
  remoteHomeDir?: string;
}

/** Restores a single env var without clobbering pre-existing isolation values. */
export function restoreEnvVar(key: string, previous: string | undefined): void {
  if (previous === undefined) delete process.env[key];
  else process.env[key] = previous;
}

/**
 * Isolates `HOME`, `OTHERSIDE_CONFIG_DIR`, and `OTHERSIDE_REMOTE_HOME` into a
 * disposable directory and returns a `restore()` handle that puts each saved
 * value back conditionally.
 */
export function isolateTestEnv(options: IsolateTestEnvOptions = {}): IsolatedTestEnv {
  const ownsRoot = options.root === undefined;
  const root = options.root ?? mkdtempSync(join(tmpdir(), options.prefix ?? "otherside-test-"));
  const homeDir = options.homeDir ?? root;
  const configDir = options.configDir ?? join(homeDir, ".otherside");
  const remoteHomeDir = options.remoteHomeDir ?? configDir;

  const previous = new Map<IsolatedEnvKey, string | undefined>(
    ISOLATED_ENV_KEYS.map((key) => [key, process.env[key]]),
  );

  process.env.HOME = homeDir;
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  process.env.OTHERSIDE_REMOTE_HOME = remoteHomeDir;

  let restored = false;
  return {
    root,
    homeDir,
    configDir,
    remoteHomeDir,
    restore() {
      if (restored) return;
      restored = true;
      for (const [key, value] of previous) {
        restoreEnvVar(key, value);
      }
      if (ownsRoot) {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

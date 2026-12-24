import { lstatSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { confineReadOnly } from "./confinement.ts";
import { trustedExecutable } from "./executable.ts";
import { type InvestigationScope, ToolRefusal } from "./scope.ts";

const MAX_OUTPUT_BYTES = 256 * 1024;
const COMMAND_TIMEOUT_MS = 60_000;

// The command line outranks every configuration file, included ones too.
const CLOSED_SETTINGS = [
  "core.fsmonitor=false",
  `core.hooksPath=${devNull}`,
  "core.pager=cat",
  `core.attributesFile=${devNull}`,
  "core.askPass=",
  "credential.helper=",
  "protocol.allow=never",
  "log.showSignature=false",
  "log.mailmap=false",
  "color.ui=never",
  "gc.auto=0",
  "maintenance.auto=false",
];

// Text conversion and external diff write temporary files through the smudge filter.
export const DIFF_DRIVERS_OFF = ["--no-ext-diff", "--no-textconv", "--submodule=short"];
export const COMMIT_VIEW_PLAIN = ["--no-show-signature", "--no-mailmap", "--no-notes"];

/** Git ran and said no: the revision, object or path it was asked for is not there. */
export class GitCommandFailure extends ToolRefusal {}

export interface GitOutput {
  text: string;
  truncated: boolean;
}

export class GitRepository {
  private readonly gitDir: string;

  constructor(
    private readonly scope: InvestigationScope,
    private readonly confine: (argv: string[]) => string[] = confineReadOnly,
  ) {
    this.gitDir = join(scope.root, ".git");
  }

  async run(args: readonly string[], signal: AbortSignal): Promise<GitOutput> {
    signal.throwIfAborted();
    if (!isPresent(this.gitDir))
      throw new ToolRefusal("The investigated directory is not a Git checkout.");
    const git = trustedExecutable("git");
    if (!git) throw new ToolRefusal("Git is not installed.");
    const settings = CLOSED_SETTINGS.flatMap((setting) => ["-c", setting]);
    // A partial clone's missing object would otherwise start `git fetch`, which writes the config.
    const child = Bun.spawn(
      this.confine([git, "--no-pager", "--no-lazy-fetch", ...settings, ...args]),
      {
        cwd: this.scope.root,
        env: gitEnvironment(this.gitDir),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const stop = (): void => {
      child.kill("SIGKILL");
    };
    let timedOut = false;
    signal.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, COMMAND_TIMEOUT_MS);
    try {
      const [output, errors, exitCode] = await Promise.all([
        boundedText(child.stdout, stop),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      signal.throwIfAborted();
      if (timedOut) throw new ToolRefusal(`Git ran longer than ${COMMAND_TIMEOUT_MS / 1000} s.`);
      if (exitCode !== 0 && !output.truncated) throw gitFailure(errors, exitCode);
      return output;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }
}

// Built from nothing, so no inherited GIT_* variable, pager, askpass or ssh command reaches Git.
function gitEnvironment(gitDir: string): Record<string, string> {
  return {
    GIT_DIR: gitDir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_LITERAL_PATHSPECS: "1",
    LC_ALL: "C",
    ...(process.platform === "win32" && process.env.SystemRoot
      ? { SystemRoot: process.env.SystemRoot }
      : {}),
  };
}

function isPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

async function boundedText(
  stream: ReadableStream<Uint8Array>,
  stop: () => void,
): Promise<GitOutput> {
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for await (const chunk of stream) {
    const room = MAX_OUTPUT_BYTES - bytes;
    bytes += chunk.byteLength;
    text += decoder.decode(chunk.subarray(0, Math.max(0, room)), { stream: true });
    if (bytes > MAX_OUTPUT_BYTES) {
      stop();
      return { text: text + decoder.decode(), truncated: true };
    }
  }
  return { text: text + decoder.decode(), truncated: false };
}

function gitFailure(errors: string, exitCode: number): ToolRefusal {
  if (errors.includes("unknown option: --no-lazy-fetch"))
    return new ToolRefusal(
      "Git history needs Git 2.44 or later; this Git cannot be kept from fetching.",
    );
  const reason = errors
    .split("\n")
    .map((line) => line.replace(/^(fatal|error): /, "").trim())
    .find((line) => line.length > 0);
  return new GitCommandFailure(
    reason ? `Git failed: ${reason}` : `Git failed with exit code ${exitCode}.`,
  );
}

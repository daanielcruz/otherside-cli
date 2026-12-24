import { linuxSandboxArgs } from "@/engine/sandbox/linux/bwrap.ts";
import { generateLogTag, generateSandboxProfile } from "@/engine/sandbox/macos.ts";
import { trustedExecutable } from "./executable.ts";

const MACOS_SANDBOX = "/usr/bin/sandbox-exec";
const PROBE_TIMEOUT_MS = 2_000;
// Nothing is writable, so no project folder has protected files to keep read-only.
const NO_PROJECT_DIR = "/";

type Confinement = (argv: string[]) => string[];
/** Whether a trivial command starts and succeeds through the given argument vector. */
export type SandboxProbe = (argv: string[]) => boolean;

const unconfined: Confinement = (argv) => argv;
let confinement: Confinement | undefined;

// No write and no network. Windows has no such layer, nor does a Linux host
// where bwrap cannot start; the child's own argv and environment confine it alone.
export function confineReadOnly(argv: string[]): string[] {
  confinement ??= platformConfinement();
  return confinement(argv);
}

function platformConfinement(): Confinement {
  if (process.platform === "darwin") return macosConfinement();
  if (process.platform === "linux") return linuxConfinement(trustedExecutable("bwrap"));
  return unconfined;
}

function macosConfinement(): Confinement {
  const profile = generateSandboxProfile({
    writeConfig: { allowOnly: [] },
    needsNetworkRestriction: true,
    projectDir: NO_PROJECT_DIR,
    logTag: generateLogTag("investigation"),
  });
  return (argv) => [MACOS_SANDBOX, "-p", profile, ...argv];
}

// Hosts that forbid unprivileged user namespaces refuse bwrap; the probe runs
// once, on first use, and its answer holds for the process.
export function linuxConfinement(
  bwrap: string | null,
  probe: SandboxProbe = startsCleanly,
): Confinement {
  if (bwrap === null) return unconfined;
  const sandbox = [
    bwrap,
    ...linuxSandboxArgs({
      writeConfig: { allowOnly: [] },
      needsNetworkRestriction: true,
      mandatoryDenySearchDepth: 0,
      projectDir: NO_PROJECT_DIR,
    }),
    "--",
  ];
  let usable: boolean | undefined;
  return (argv) => {
    usable ??= probe([...sandbox, trustedExecutable("true") ?? "/bin/true"]);
    return usable ? [...sandbox, ...argv] : argv;
  };
}

function startsCleanly(argv: string[]): boolean {
  const result = Bun.spawnSync(argv, {
    env: {},
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    timeout: PROBE_TIMEOUT_MS,
  });
  return result.exitCode === 0;
}

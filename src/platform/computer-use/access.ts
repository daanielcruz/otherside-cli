import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { computerUseHelper } from "./helper.ts";

const run = promisify(execFile);
const access = z.strictObject({ accessibility: z.boolean(), screenRecording: z.boolean() });
type ComputerAccess = z.infer<typeof access>;
type Permission = keyof ComputerAccess;
const CHECK_TIMEOUT_MS = 3_000;
const SETTINGS_TIMEOUT_MS = 120_000;

// Permission requests may wait on a system dialog. Never put a passive check
// behind that dialog or send settings operations through a model command channel.
export function createComputerAccess(resolveHelper: () => Promise<string>) {
  let opening = false;

  async function invoke(signal: AbortSignal, permission?: Permission): Promise<string> {
    signal.throwIfAborted();
    const helper = await resolveHelper();
    signal.throwIfAborted();
    const args = permission ? ["--open-settings", permission] : ["--check-access"];
    try {
      const { stdout } = await run(helper, args, {
        env: { PATH: "/usr/bin:/bin" },
        signal,
        timeout: permission ? SETTINGS_TIMEOUT_MS : CHECK_TIMEOUT_MS,
        maxBuffer: 1024,
      });
      return stdout;
    } catch {
      signal.throwIfAborted();
      if (permission) throw new Error("Could not open System Settings.");
      throw new Error("Could not check Computer Use permissions.");
    }
  }

  async function check(signal: AbortSignal): Promise<ComputerAccess> {
    const output = await invoke(signal);
    signal.throwIfAborted();
    try {
      const value: unknown = JSON.parse(output);
      return access.parse(value);
    } catch {
      throw new Error("Invalid Computer Use permission response.");
    }
  }

  async function open(permission: Permission, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!access.keyof().safeParse(permission).success) throw new Error("Unknown permission.");
    if (opening) throw new Error("A Computer Use permission request is already in progress.");
    opening = true;
    try {
      const output = await invoke(signal, permission);
      signal.throwIfAborted();
      if (output) throw new Error("Unexpected Computer Use settings response.");
    } finally {
      opening = false;
    }
  }

  return { check, open };
}

const permissions = createComputerAccess(computerUseHelper);

export async function checkComputerAccess(signal: AbortSignal): Promise<ComputerAccess> {
  return permissions.check(signal);
}

export async function openComputerSettings(
  permission: Permission,
  signal: AbortSignal,
): Promise<void> {
  return permissions.open(permission, signal);
}

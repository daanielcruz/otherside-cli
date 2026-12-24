import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32 } from "node:path";
import { promisify } from "node:util";
import { getPlatform, type Platform } from "@/kernel/std/proc/platform.ts";

const execFileAsync = promisify(execFile);

export type DesktopLaunchResult = { ok: true } | { ok: false; error: string };

export interface LaunchInvocation {
  command: string;
  args: readonly string[];
  /** Windows explorer.exe routinely exits with status 1 even when the window opened. */
  ignoreNonZeroExit?: boolean;
}

export interface DesktopLaunchDeps {
  platform: () => Platform;
  env: () => NodeJS.ProcessEnv;
  home: () => string;
  exists: (path: string) => boolean;
  which: (binary: string) => string | null;
  toWindowsPath: (linuxPath: string) => Promise<string | null>;
  launch: (invocation: LaunchInvocation) => Promise<DesktopLaunchResult>;
}

const LAUNCH_SETTLE_MS = 150;
const WSLPATH_TIMEOUT_MS = 5_000;

async function defaultToWindowsPath(linuxPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("wslpath", ["-w", linuxPath], {
      timeout: WSLPATH_TIMEOUT_MS,
    });
    const converted = stdout.trim();
    return converted.length > 0 ? converted : null;
  } catch {
    return null;
  }
}

function defaultLaunch(invocation: LaunchInvocation): Promise<DesktopLaunchResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: DesktopLaunchResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(invocation.command, [...invocation.args], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
    } catch (error) {
      finish({ ok: false, error: error instanceof Error ? error.message : String(error) });
      return;
    }

    child.once("error", (error) => {
      finish({ ok: false, error: error.message });
    });

    child.once("exit", (code) => {
      if (code === 0 || code === null || invocation.ignoreNonZeroExit) {
        finish({ ok: true });
      } else {
        finish({ ok: false, error: `${invocation.command} exited with code ${code}` });
      }
    });

    const timer = setTimeout(() => {
      child.unref();
      finish({ ok: true });
    }, LAUNCH_SETTLE_MS);
    timer.unref?.();
  });
}

const DEFAULT_DEPS: DesktopLaunchDeps = {
  platform: getPlatform,
  env: () => process.env,
  home: homedir,
  exists: existsSync,
  which: (binary) => Bun.which(binary),
  toWindowsPath: defaultToWindowsPath,
  launch: defaultLaunch,
};

function firstExisting(
  paths: readonly (string | undefined)[],
  deps: DesktopLaunchDeps,
): string | null {
  for (const candidate of paths) {
    if (candidate && deps.exists(candidate)) return candidate;
  }
  return null;
}

function resolveWindowsCodeInvocation(
  whichResult: string | null,
  target: string,
  deps: DesktopLaunchDeps,
): LaunchInvocation | null {
  if (!whichResult) return null;
  const lower = whichResult.toLowerCase();
  if (lower.endsWith(".exe")) return { command: whichResult, args: [target] };
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    const exeName = lower.includes("insiders") ? "Code - Insiders.exe" : "Code.exe";
    const sibling = win32.join(win32.dirname(win32.dirname(whichResult)), exeName);
    if (deps.exists(sibling)) return { command: sibling, args: [target] };
    return { command: "cmd.exe", args: ["/d", "/c", whichResult, target] };
  }
  return { command: whichResult, args: [target] };
}

function windowsVsCodeCandidates(env: NodeJS.ProcessEnv): string[] {
  const localAppData = env.LOCALAPPDATA ?? env.LocalAppData;
  const programFiles = env.ProgramFiles ?? env.PROGRAMFILES;
  const programFilesX86 = env["ProgramFiles(x86)"] ?? env["PROGRAMFILES(X86)"];
  const candidates: string[] = [];
  if (localAppData) {
    candidates.push(win32.join(localAppData, "Programs", "Microsoft VS Code", "Code.exe"));
  }
  if (programFiles) {
    candidates.push(win32.join(programFiles, "Microsoft VS Code", "Code.exe"));
  }
  if (programFilesX86) {
    candidates.push(win32.join(programFilesX86, "Microsoft VS Code", "Code.exe"));
  }
  if (localAppData) {
    candidates.push(
      win32.join(localAppData, "Programs", "Microsoft VS Code Insiders", "Code - Insiders.exe"),
    );
  }
  if (programFiles) {
    candidates.push(win32.join(programFiles, "Microsoft VS Code Insiders", "Code - Insiders.exe"));
  }
  return candidates;
}

export async function resolveOpenDirectoryInvocation(
  dir: string,
  deps: DesktopLaunchDeps = DEFAULT_DEPS,
): Promise<LaunchInvocation | { error: string }> {
  const platform = deps.platform();
  if (platform === "macos") {
    return { command: "open", args: [dir] };
  }
  if (platform === "windows") {
    return { command: "explorer.exe", args: [dir], ignoreNonZeroExit: true };
  }
  if (platform === "wsl") {
    const winPath = await deps.toWindowsPath(dir);
    if (winPath && (deps.which("explorer.exe") || deps.exists("/mnt/c/Windows/explorer.exe"))) {
      return {
        command: deps.which("explorer.exe") ?? "/mnt/c/Windows/explorer.exe",
        args: [winPath],
        ignoreNonZeroExit: true,
      };
    }
  }
  const xdg = deps.which("xdg-open");
  if (xdg) return { command: xdg, args: [dir] };
  const gio = deps.which("gio");
  if (gio) return { command: gio, args: ["open", dir] };
  return { error: "No file manager launcher found (tried xdg-open, gio)." };
}

export async function resolveVsCodeInvocation(
  target: string,
  deps: DesktopLaunchDeps = DEFAULT_DEPS,
): Promise<LaunchInvocation | { error: string }> {
  const platform = deps.platform();
  if (platform === "macos") {
    const cli = deps.which("code");
    if (cli) return { command: cli, args: [target] };
    const home = deps.home();
    const bundledCli = firstExisting(
      [
        "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
        join(home, "Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"),
      ],
      deps,
    );
    if (bundledCli) return { command: bundledCli, args: [target] };
    const appBundle = firstExisting(
      ["/Applications/Visual Studio Code.app", join(home, "Applications/Visual Studio Code.app")],
      deps,
    );
    if (appBundle) return { command: "open", args: ["-a", appBundle, target] };

    const insidersCli =
      deps.which("code-insiders") ??
      firstExisting(
        [
          "/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code",
          join(
            home,
            "Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code",
          ),
        ],
        deps,
      );
    if (insidersCli) return { command: insidersCli, args: [target] };
    const insidersApp = firstExisting(
      [
        "/Applications/Visual Studio Code - Insiders.app",
        join(home, "Applications/Visual Studio Code - Insiders.app"),
      ],
      deps,
    );
    if (insidersApp) return { command: "open", args: ["-a", insidersApp, target] };
    return { error: "VS Code not found. Install Visual Studio Code or add `code` to PATH." };
  }

  if (platform === "windows") {
    const directExe = firstExisting(windowsVsCodeCandidates(deps.env()), deps);
    if (directExe) return { command: directExe, args: [target] };
    const fromPath =
      resolveWindowsCodeInvocation(deps.which("code"), target, deps) ??
      resolveWindowsCodeInvocation(deps.which("code.cmd"), target, deps) ??
      resolveWindowsCodeInvocation(deps.which("code-insiders"), target, deps) ??
      resolveWindowsCodeInvocation(deps.which("code-insiders.cmd"), target, deps);
    if (fromPath) return fromPath;
    return { error: "VS Code not found. Install Visual Studio Code or add `code` to PATH." };
  }

  if (platform === "wsl") {
    const cli = deps.which("code") ?? deps.which("code-insiders");
    if (cli) return { command: cli, args: [target] };
    const winCode = deps.which("code.exe");
    const winPath = winCode ? await deps.toWindowsPath(target) : null;
    if (winCode && winPath) return { command: winCode, args: [winPath] };
    return { error: "VS Code not found. Install VS Code with WSL support or add `code` to PATH." };
  }

  const linuxCli =
    deps.which("code") ??
    firstExisting(
      [
        "/usr/bin/code",
        "/usr/local/bin/code",
        "/snap/bin/code",
        "/var/lib/flatpak/exports/bin/com.visualstudio.code",
      ],
      deps,
    ) ??
    deps.which("code-insiders");
  if (linuxCli) return { command: linuxCli, args: [target] };
  return { error: "VS Code not found. Install Visual Studio Code or add `code` to PATH." };
}

export async function openDirectory(
  dir: string,
  deps: DesktopLaunchDeps = DEFAULT_DEPS,
): Promise<DesktopLaunchResult> {
  const invocation = await resolveOpenDirectoryInvocation(dir, deps);
  if ("error" in invocation) return { ok: false, error: invocation.error };
  return deps.launch(invocation);
}

export async function openInVsCode(
  target: string,
  deps: DesktopLaunchDeps = DEFAULT_DEPS,
): Promise<DesktopLaunchResult> {
  const invocation = await resolveVsCodeInvocation(target, deps);
  if ("error" in invocation) return { ok: false, error: invocation.error };
  return deps.launch(invocation);
}

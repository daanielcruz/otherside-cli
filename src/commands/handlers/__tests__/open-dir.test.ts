import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { buildCatalog, type SlashCommand } from "@/commands/catalog.ts";
import { handleCode, handleOpen } from "@/commands/handlers/open-dir.ts";
import type { SlashContext } from "@/commands/types.ts";
import {
  type DesktopLaunchDeps,
  type LaunchInvocation,
  resolveOpenDirectoryInvocation,
  resolveVsCodeInvocation,
} from "@/kernel/std/desktop-launch.ts";
import type { Platform } from "@/kernel/std/proc/platform.ts";

function fakeDeps(
  platform: Platform,
  overrides: Partial<DesktopLaunchDeps> = {},
): { deps: DesktopLaunchDeps; launched: LaunchInvocation[] } {
  const launched: LaunchInvocation[] = [];
  const deps: DesktopLaunchDeps = {
    platform: () => platform,
    env: () => ({}),
    home: () => "/home/tester",
    exists: () => false,
    which: () => null,
    toWindowsPath: async () => null,
    launch: async (invocation) => {
      launched.push(invocation);
      return { ok: true };
    },
    ...overrides,
  };
  return { deps, launched };
}

function fakeCtx(cwd: string): SlashContext {
  return { session: { cwd } } as unknown as SlashContext;
}

const OPEN_CMD: SlashCommand = {
  name: "open",
  kind: "instant",
  description: "open the current directory in the file manager",
};

const CODE_CMD: SlashCommand = {
  name: "code",
  kind: "instant",
  description: "open the current directory in VS Code",
};

describe("/open and /code catalog entries", () => {
  test("registers both /open and /code as instant commands", () => {
    const catalog = buildCatalog();
    expect(catalog.find((c) => c.name === "open")?.kind).toBe("instant");
    expect(catalog.find((c) => c.name === "code")?.kind).toBe("instant");
  });
});

describe("cross-platform directory launcher (/open)", () => {
  test("uses open on macOS", async () => {
    const { deps } = fakeDeps("macos");
    expect(await resolveOpenDirectoryInvocation("/workspace/demo", deps)).toEqual({
      command: "open",
      args: ["/workspace/demo"],
    });
  });

  test("uses explorer.exe on Windows and tolerates non-zero exit", async () => {
    const { deps } = fakeDeps("windows");
    expect(await resolveOpenDirectoryInvocation("C:\\work\\demo", deps)).toEqual({
      command: "explorer.exe",
      args: ["C:\\work\\demo"],
      ignoreNonZeroExit: true,
    });
  });

  test("converts path with wslpath and launches explorer.exe on WSL", async () => {
    const { deps } = fakeDeps("wsl", {
      which: (bin) => (bin === "explorer.exe" ? "/mnt/c/Windows/explorer.exe" : null),
      toWindowsPath: async (p) =>
        p === "/home/dev/app" ? "\\\\wsl.localhost\\Ubuntu\\home\\dev\\app" : null,
    });
    expect(await resolveOpenDirectoryInvocation("/home/dev/app", deps)).toEqual({
      command: "/mnt/c/Windows/explorer.exe",
      args: ["\\\\wsl.localhost\\Ubuntu\\home\\dev\\app"],
      ignoreNonZeroExit: true,
    });
  });

  test("uses xdg-open on Linux and falls back to gio open", async () => {
    const withXdg = fakeDeps("linux", {
      which: (bin) => (bin === "xdg-open" ? "/usr/bin/xdg-open" : null),
    }).deps;
    expect(await resolveOpenDirectoryInvocation("/srv/app", withXdg)).toEqual({
      command: "/usr/bin/xdg-open",
      args: ["/srv/app"],
    });

    const withGio = fakeDeps("linux", {
      which: (bin) => (bin === "gio" ? "/usr/bin/gio" : null),
    }).deps;
    expect(await resolveOpenDirectoryInvocation("/srv/app", withGio)).toEqual({
      command: "/usr/bin/gio",
      args: ["open", "/srv/app"],
    });

    const missing = fakeDeps("linux").deps;
    expect(await resolveOpenDirectoryInvocation("/srv/app", missing)).toEqual({
      error: "No file manager launcher found (tried xdg-open, gio).",
    });
  });
});

describe("cross-platform VS Code launcher (/code)", () => {
  test("macOS prefers code CLI, then bundled CLI, then open -a Visual Studio Code", async () => {
    const fromPath = fakeDeps("macos", {
      which: (bin) => (bin === "code" ? "/usr/local/bin/code" : null),
    }).deps;
    expect(await resolveVsCodeInvocation("/work/repo", fromPath)).toEqual({
      command: "/usr/local/bin/code",
      args: ["/work/repo"],
    });

    const bundled = "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code";
    const fromBundleCli = fakeDeps("macos", {
      exists: (p) => p === bundled,
    }).deps;
    expect(await resolveVsCodeInvocation("/work/repo", fromBundleCli)).toEqual({
      command: bundled,
      args: ["/work/repo"],
    });

    const fromApp = fakeDeps("macos", {
      exists: (p) => p === "/Applications/Visual Studio Code.app",
    }).deps;
    expect(await resolveVsCodeInvocation("/work/repo", fromApp)).toEqual({
      command: "open",
      args: ["-a", "/Applications/Visual Studio Code.app", "/work/repo"],
    });
  });

  test("Windows prefers Code.exe directly, resolves sibling Code.exe from code.cmd, and falls back to cmd.exe for shims", async () => {
    const standardExe = "C:\\Users\\dev\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe";
    const fromLocalAppData = fakeDeps("windows", {
      env: () => ({ LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" }),
      exists: (p) => p === standardExe,
    }).deps;
    expect(await resolveVsCodeInvocation("C:\\work\\repo", fromLocalAppData)).toEqual({
      command: standardExe,
      args: ["C:\\work\\repo"],
    });

    const fromCmd = fakeDeps("windows", {
      which: (bin) => (bin === "code.cmd" ? "D:\\Apps\\VSCode\\bin\\code.cmd" : null),
      exists: (p) => p === "D:\\Apps\\VSCode\\Code.exe",
    }).deps;
    expect(await resolveVsCodeInvocation("C:\\work\\repo", fromCmd)).toEqual({
      command: "D:\\Apps\\VSCode\\Code.exe",
      args: ["C:\\work\\repo"],
    });

    const fromShim = fakeDeps("windows", {
      which: (bin) => (bin === "code.cmd" ? "C:\\scoop\\shims\\code.cmd" : null),
    }).deps;
    expect(await resolveVsCodeInvocation("C:\\work\\repo", fromShim)).toEqual({
      command: "cmd.exe",
      args: ["/d", "/c", "C:\\scoop\\shims\\code.cmd", "C:\\work\\repo"],
    });
  });

  test("WSL uses Remote-WSL code CLI when present, falling back to code.exe with Windows path", async () => {
    const withRemote = fakeDeps("wsl", {
      which: (bin) => (bin === "code" ? "/mnt/c/vscode/bin/code" : null),
    }).deps;
    expect(await resolveVsCodeInvocation("/home/dev/repo", withRemote)).toEqual({
      command: "/mnt/c/vscode/bin/code",
      args: ["/home/dev/repo"],
    });

    const withWinExe = fakeDeps("wsl", {
      which: (bin) => (bin === "code.exe" ? "/mnt/c/vscode/Code.exe" : null),
      toWindowsPath: async () => "C:\\work\\repo",
    }).deps;
    expect(await resolveVsCodeInvocation("/mnt/c/work/repo", withWinExe)).toEqual({
      command: "/mnt/c/vscode/Code.exe",
      args: ["C:\\work\\repo"],
    });
  });

  test("Linux checks PATH, standard install paths, and reports a clear error when missing", async () => {
    const fromSnap = fakeDeps("linux", {
      exists: (p) => p === "/snap/bin/code",
    }).deps;
    expect(await resolveVsCodeInvocation("/srv/repo", fromSnap)).toEqual({
      command: "/snap/bin/code",
      args: ["/srv/repo"],
    });

    const missing = fakeDeps("linux").deps;
    expect(await resolveVsCodeInvocation("/srv/repo", missing)).toEqual({
      error: "VS Code not found. Install Visual Studio Code or add `code` to PATH.",
    });
  });
});

describe("handleOpen and handleCode", () => {
  test("opens current directory by default and supports optional subpath", async () => {
    const { deps, launched } = fakeDeps("macos", {
      exists: () => true,
      which: (bin) => (bin === "code" ? "/usr/local/bin/code" : null),
    });

    const openRes = await handleOpen(OPEN_CMD, "", fakeCtx("/workspace/project"), deps);
    expect(openRes.feedback).toBe("Opened /workspace/project");
    expect(launched[0]).toEqual({ command: "open", args: ["/workspace/project"] });

    const codeRes = await handleCode(CODE_CMD, "src", fakeCtx("/workspace/project"), deps);
    expect(codeRes.feedback).toBe(`Opened ${resolve("/workspace/project/src")} in VS Code`);
    expect(launched[1]).toEqual({
      command: "/usr/local/bin/code",
      args: [resolve("/workspace/project/src")],
    });
  });

  test("reports missing paths and launch errors without throwing", async () => {
    const missing = fakeDeps("macos", { exists: () => false }).deps;
    expect(
      (await handleOpen(OPEN_CMD, "nope", fakeCtx("/workspace/project"), missing)).feedback,
    ).toBe(`Couldn't find ${resolve("/workspace/project/nope")}.`);

    const failLaunch = fakeDeps("macos", {
      exists: () => true,
      which: (bin) => (bin === "code" ? "/usr/local/bin/code" : null),
      launch: async () => ({ ok: false, error: "spawn EACCES" }),
    }).deps;
    expect(
      (await handleCode(CODE_CMD, "", fakeCtx("/workspace/project"), failLaunch)).feedback,
    ).toBe("Couldn't open /workspace/project in VS Code: spawn EACCES");
  });
});

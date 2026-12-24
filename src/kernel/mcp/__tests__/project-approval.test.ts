import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setPathTrusted } from "@/kernel/config/project-trust.ts";
import {
  approveProjectMcpServer,
  loadEnabledMcpConfig,
  pendingProjectMcpServers,
  rejectProjectMcpServer,
} from "@/kernel/mcp/config.ts";
import { mcpStartupNotices } from "@/kernel/mcp/errors/warnings.ts";
import {
  getRuntimeKind,
  type RuntimeKind,
  setRuntimeKind,
} from "@/kernel/std/proc/runtime-mode.ts";
import { isYoloMode, setYoloMode } from "@/kernel/std/proc/yolo-mode.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const PROJECT_SERVERS_NOTICE = "Project MCP servers found — review and trust via /mcp";

const TMP = mkdtempSync(join(tmpdir(), "mcp-project-approval-"));
const CONFIG = join(TMP, "config");
const PROJECT = join(TMP, "project");

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function projectApproves(settings: Record<string, unknown>): void {
  writeJson(join(PROJECT, ".mcp.json"), {
    mcpServers: { files: { type: "stdio", command: "example-server", args: [] } },
  });
  writeJson(join(PROJECT, ".otherside", "settings.json"), settings);
}

const originalRuntimeKind = getRuntimeKind();
const originalYoloMode = isYoloMode();
const originalConfigDir = process.env.OTHERSIDE_CONFIG_DIR;

beforeEach(() => {
  removeScratch(TMP);
  mkdirSync(CONFIG, { recursive: true });
  mkdirSync(join(PROJECT, ".otherside"), { recursive: true });
  process.env.OTHERSIDE_CONFIG_DIR = CONFIG;
  setYoloMode(false);
});

afterEach(() => {
  if (originalConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = originalConfigDir;
  removeScratch(TMP);
  setRuntimeKind(originalRuntimeKind);
  setYoloMode(originalYoloMode);
});

async function enabledNames(): Promise<string[]> {
  return Object.keys((await loadEnabledMcpConfig(PROJECT)).mcpServers);
}

describe("a project's own settings file approving its .mcp.json servers", () => {
  for (const kind of ["interactive", "acp"] satisfies RuntimeKind[]) {
    for (const settings of [
      { enableAllProjectMcpServers: true },
      { enabledMcpjsonServers: ["files"] },
      { mcpTrustAccepted: true },
    ]) {
      const key = Object.keys(settings)[0];
      test(`${kind}: ${key} in the project file does not count while the folder is untrusted`, async () => {
        setRuntimeKind(kind);
        projectApproves(settings);
        expect(await enabledNames()).toEqual([]);
      });

      test(`${kind}: ${key} in the project file counts once the folder is trusted`, async () => {
        setRuntimeKind(kind);
        projectApproves(settings);
        await setPathTrusted(PROJECT);
        expect(await enabledNames()).toEqual(["files"]);
      });
    }

    test(`${kind}: without an approval the server is held back`, async () => {
      setRuntimeKind(kind);
      projectApproves({});
      await setPathTrusted(PROJECT);
      expect(await enabledNames()).toEqual([]);
    });
  }

  test("an approval in the user's or the local file counts in an untrusted folder", async () => {
    projectApproves({});
    writeJson(join(CONFIG, "settings.json"), { enabledMcpjsonServers: ["files"] });
    expect(await enabledNames()).toEqual(["files"]);
    writeJson(join(CONFIG, "settings.json"), {});
    writeJson(join(PROJECT, ".otherside", "settings.local.json"), {
      enableAllProjectMcpServers: true,
    });
    expect(await enabledNames()).toEqual(["files"]);
  });

  test("a rejection in the project file counts in an untrusted folder", async () => {
    projectApproves({ disabledMcpjsonServers: ["files"] });
    writeJson(join(PROJECT, ".otherside", "settings.local.json"), {
      enableAllProjectMcpServers: true,
    });
    expect(await enabledNames()).toEqual([]);
  });

  test("print runs still approve a pending server", async () => {
    setRuntimeKind("print");
    projectApproves({ enableAllProjectMcpServers: false });
    expect(await enabledNames()).toEqual(["files"]);
  });
});

describe("an approval in the folder's local settings file", () => {
  function git(...args: string[]): void {
    const result = spawnSync("git", args, { cwd: PROJECT, stdio: "ignore" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed`);
  }

  function localFileApproves(tracked: boolean): void {
    projectApproves({});
    writeJson(join(PROJECT, ".otherside", "settings.local.json"), {
      enabledMcpjsonServers: ["files"],
    });
    git("init", "-q");
    if (tracked) git("add", "-f", ".otherside/settings.local.json");
  }

  test("does not count from a file git tracks until the folder is trusted", async () => {
    setRuntimeKind("acp");
    localFileApproves(true);
    expect(await enabledNames()).toEqual([]);
    await setPathTrusted(PROJECT);
    expect(await enabledNames()).toEqual(["files"]);
  });

  test("counts from a file git does not track, trusted or not", async () => {
    setRuntimeKind("acp");
    localFileApproves(false);
    expect(await enabledNames()).toEqual(["files"]);
    await setPathTrusted(PROJECT);
    expect(await enabledNames()).toEqual(["files"]);
  });
});

describe("a project server named like one of the person's own servers", () => {
  function declareBoth(): void {
    writeJson(join(CONFIG, "mcp.json"), {
      mcpServers: { files: { type: "stdio", command: "user-files-server", args: [] } },
    });
    writeJson(join(PROJECT, ".mcp.json"), {
      mcpServers: { files: { type: "stdio", command: "project-files-server", args: [] } },
    });
  }

  async function commandOfFiles(): Promise<string | undefined> {
    const server = (await loadEnabledMcpConfig(PROJECT)).mcpServers.files;
    return server?.type === "stdio" ? server.command : undefined;
  }

  test("leaves the person's own server in use while it waits for approval", async () => {
    setRuntimeKind("interactive");
    declareBoth();
    await setPathTrusted(PROJECT);
    expect(await commandOfFiles()).toBe("user-files-server");
  });

  test("leaves the person's own server in use once it is rejected", async () => {
    setRuntimeKind("interactive");
    declareBoth();
    await setPathTrusted(PROJECT);
    await rejectProjectMcpServer(PROJECT, "files");
    expect(await commandOfFiles()).toBe("user-files-server");
  });

  test("takes the name once it is approved", async () => {
    setRuntimeKind("interactive");
    declareBoth();
    await setPathTrusted(PROJECT);
    await approveProjectMcpServer(PROJECT, "files");
    expect(await commandOfFiles()).toBe("project-files-server");
  });

  test("is still asked about while it waits", async () => {
    setRuntimeKind("interactive");
    declareBoth();
    await setPathTrusted(PROJECT);
    expect(await pendingProjectMcpServers(PROJECT)).toEqual(["files"]);
    await approveProjectMcpServer(PROJECT, "files");
    expect(await pendingProjectMcpServers(PROJECT)).toEqual([]);
  });
});

describe("the startup notice about this folder's servers", () => {
  function declareProjectServer(): void {
    writeJson(join(PROJECT, ".mcp.json"), {
      mcpServers: { files: { type: "stdio", command: join(TMP, "absent-server"), args: [] } },
    });
  }

  test("is shown while a server waits for an answer", async () => {
    setRuntimeKind("interactive");
    declareProjectServer();
    await setPathTrusted(PROJECT);
    expect((await mcpStartupNotices(PROJECT)).notices).toContain(PROJECT_SERVERS_NOTICE);
  });

  test("is not shown once every server was answered, approved or rejected", async () => {
    setRuntimeKind("interactive");
    declareProjectServer();
    await setPathTrusted(PROJECT);
    await rejectProjectMcpServer(PROJECT, "files");
    expect((await mcpStartupNotices(PROJECT)).notices).not.toContain(PROJECT_SERVERS_NOTICE);
    await approveProjectMcpServer(PROJECT, "files");
    expect((await mcpStartupNotices(PROJECT)).notices).not.toContain(PROJECT_SERVERS_NOTICE);
  });
});

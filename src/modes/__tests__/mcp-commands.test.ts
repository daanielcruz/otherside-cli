import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setMcpClientSpawnerForTests } from "@/kernel/mcp/client/registry.ts";
import {
  addMcpServer,
  approveProjectMcpServer,
  disableMcpServer,
  loadEffectiveMcpConfigWithSources,
  loadEnabledMcpConfig,
  loadMcpServerStates,
  mcpConfigPath,
  readProjectMcpServerStatus,
  rejectProjectMcpServer,
  removeMcpServer,
  resetProjectMcpChoices,
  setPluginMcpServersProvider,
} from "@/kernel/mcp/config.ts";
import { maskMcpConfig, redactMcpText } from "@/kernel/mcp/display.ts";
import { closeAllClients } from "@/kernel/mcp/index.ts";
import { loadOAuthRecord, patchOAuthRecord } from "@/kernel/mcp/oauth/token-store.ts";
import { type McpClient, UnauthorizedError } from "@/kernel/mcp/protocol/types.ts";
import { expandServerEnvironment } from "@/kernel/mcp/server-config.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { isYoloMode, setYoloMode } from "@/kernel/std/proc/yolo-mode.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { parseArgs } from "@/modes/args.ts";
import { runMcpCommand } from "@/modes/mcp/index.ts";
import { loadMcpRows } from "@/ui/panels/mcp/data.ts";

const originalCwd = process.cwd();
const originalTrackedCwd = getTrackedCwd();
const originalRuntimeKind = getRuntimeKind();
const originalYoloMode = isYoloMode();
let root: string;
let project: string;
let configRoot: string;
let stdout = "";
let stderr = "";
let connected: string[] = [];
let closed = 0;
const environmentKeys = [
  "HOME",
  "OTHERSIDE_CONFIG_DIR",
  "OTHERSIDE_CLI_MCP_CONFIGS",
  "OTHERSIDE_FLAG_SETTINGS",
  "MCP_CLIENT_SECRET",
  "FIXTURE_MCP_ENDPOINT",
  "FIXTURE_MCP_EXECUTABLE",
  "FIXTURE_MCP_ARGUMENT",
  "FIXTURE_MCP_INDIRECT",
] as const;
const environment = new Map(environmentKeys.map((key) => [key, process.env[key]]));
let restoreOutput: () => void;

function fakeClient(): McpClient {
  return {
    listTools: async () => [
      { name: "fixture", description: "Local fixture tool", inputSchema: {} },
    ],
    callTool: async () => ({}),
    listResources: async () => [],
    readResource: async () => ({}),
    listDirectory: async () => ({ resources: [] }),
    listPrompts: async () => [],
    getPrompt: async () => ({}),
    serverCapabilities: () => ({ tools: {} }),
    serverInstructions: () => null,
    announce() {},
    isClosed: () => false,
    close: () => {
      closed++;
    },
  };
}

function json(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function run(...args: string[]): Promise<number> {
  stdout = "";
  stderr = "";
  const mode = parseArgs(["bun", "otherside", "mcp", ...args]);
  if (mode.kind !== "mcp") throw new Error(`Expected MCP mode: ${JSON.stringify(mode)}`);
  return runMcpCommand(mode.command);
}

beforeEach(() => {
  // The canonical path, so printed locations compare equal where the temp root is a symlink.
  root = realpathSync(mkdtempSync(join(tmpdir(), "terminal-mcp-")));
  project = join(root, "project");
  configRoot = join(root, "config");
  mkdirSync(join(project, ".otherside"), { recursive: true });
  mkdirSync(configRoot, { recursive: true });
  for (const key of environmentKeys) delete process.env[key];
  process.env.HOME = join(root, "home");
  process.env.OTHERSIDE_CONFIG_DIR = configRoot;
  process.chdir(project);
  setTrackedCwd(project);
  setRuntimeKind("interactive");
  setYoloMode(false);
  connected = [];
  closed = 0;
  stdout = "";
  stderr = "";
  setMcpClientSpawnerForTests(async (name) => {
    connected.push(name);
    return fakeClient();
  });
  const outputSpy = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  const errorSpy = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  restoreOutput = () => {
    outputSpy.mockRestore();
    errorSpy.mockRestore();
  };
});

afterEach(async () => {
  await closeAllClients();
  setMcpClientSpawnerForTests(null);
  setPluginMcpServersProvider(() => ({}));
  restoreOutput();
  process.chdir(originalCwd);
  setTrackedCwd(originalTrackedCwd);
  setRuntimeKind(originalRuntimeKind);
  setYoloMode(originalYoloMode);
  for (const [key, value] of environment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  removeScratch(root);
});

describe("MCP terminal mutations share the loader's state", () => {
  test("add stdio persists local environment and separated subprocess arguments", async () => {
    expect(
      await run(
        "add",
        "stdio-fixture",
        "-e",
        "KEY=fixture=value",
        "--",
        "fixture-server",
        "--flag",
        "argument",
      ),
    ).toBe(0);
    const loaded = await loadEffectiveMcpConfigWithSources(project);
    expect(loaded.config.mcpServers["stdio-fixture"]).toMatchObject({
      type: "stdio",
      command: "fixture-server",
      args: ["--flag", "argument"],
      env: { KEY: "fixture=value" },
    });
    expect(loaded.sources["stdio-fixture"]?.scope).toBe("local");
    expect(stdout).toContain("File modified:");
    expect(readFileSync(join(project, ".otherside", ".gitignore"), "utf8")).toContain(
      "settings.local.json",
    );
  });
  test.each([
    "user",
    "project",
    "local",
  ] as const)("adds and removes %s scope without clobbering other fields or modes", async (scope) => {
    const path = mcpConfigPath(project, scope);
    json(path, { untouched: { key: true }, mcpServers: {} });
    chmodSync(path, 0o640);
    expect(await run("add", "sample", "fixture-server", "--scope", scope)).toBe(0);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(JSON.parse(readFileSync(path, "utf8")).untouched).toEqual({ key: true });
    expect(await run("remove", "sample", "-s", scope)).toBe(0);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(JSON.parse(readFileSync(path, "utf8")).mcpServers).toEqual({});
  });
  test("project add does not approve .mcp.json or run its subprocess", async () => {
    expect(await run("add", "pending", "fixture-server", "--scope", "project")).toBe(0);
    expect(await readProjectMcpServerStatus(project, "pending")).toBe("pending");
    expect((await loadEnabledMcpConfig(project)).mcpServers).toEqual({});
    expect(await run("list")).toBe(0);
    expect(stdout).toContain("Pending approval");
    expect(connected).toEqual([]);
    expect((await loadMcpRows())[0]?.inspection.status).toBe("untrusted");
  });
  test.each([
    "http",
    "sse",
    "streamable-http",
  ])("adds %s headers and OAuth options without secret disclosure", async (transport) => {
    process.env.MCP_CLIENT_SECRET = "fixture-oauth-secret";
    expect(
      await run(
        "add",
        "remote",
        "https://example.test/mcp?token=fixture-url-secret",
        "-t",
        transport,
        "-H",
        "Authorization: fixture-header-secret",
        "--client-id",
        "fixture-client",
        "--client-secret",
        "--callback-port",
        "8123",
      ),
    ).toBe(0);
    const config = (await loadEffectiveMcpConfigWithSources(project)).config.mcpServers.remote;
    expect(config).toMatchObject({
      type: transport === "streamable-http" ? "http" : transport,
      oauth: { clientId: "fixture-client", callbackPort: 8123 },
      headers: { Authorization: "fixture-header-secret" },
    });
    expect(
      loadOAuthRecord("remote", "https://example.test/mcp?token=fixture-url-secret").client
        ?.clientSecret,
    ).toBe("fixture-oauth-secret");
    expect(stdout).not.toContain("fixture-header-secret");
    expect(stdout).not.toContain("fixture-url-secret");
    expect(stdout).not.toContain("fixture-oauth-secret");
    expect(readFileSync(mcpConfigPath(project, "local"), "utf8")).not.toContain(
      "fixture-oauth-secret",
    );
    expect(await run("get", "remote")).toBe(0);
    expect(stdout).toContain("Authorization: [REDACTED]");
    expect(stdout).toContain("client_secret configured");
    expect(stdout).not.toContain("fixture-header-secret");
    expect(stdout).not.toContain("fixture-url-secret");
    expect(stdout).not.toContain("fixture-oauth-secret");
    expect(await run("remove", "remote")).toBe(0);
    expect(loadOAuthRecord("remote", "https://example.test/mcp?token=fixture-url-secret")).toEqual(
      {},
    );
  });
  test.each([
    "0",
    "65536",
    "1.2",
    "bad",
    "",
  ])("rejects callback port %s without writing", async (port) => {
    expect(
      await run(
        "add",
        "remote",
        "https://example.test/mcp",
        "-t",
        "http",
        `--callback-port=${port}`,
      ),
    ).toBe(1);
    expect(stderr).toContain("integer in [1, 65535]");
    expect(existsSync(mcpConfigPath(project, "local"))).toBe(false);
  });
  test("missing client secret in non-TTY mode does not leave partial config", async () => {
    if (process.stdin.isTTY) return;
    expect(
      await run(
        "add",
        "remote",
        "https://example.test/mcp",
        "-t",
        "http",
        "--client-id",
        "fixture",
        "--client-secret",
      ),
    ).toBe(1);
    expect(stderr).toContain("No TTY available");
    expect(existsSync(mcpConfigPath(project, "local"))).toBe(false);
  });
  test("ignores OAuth options for stdio and warns about URL-like commands", async () => {
    expect(await run("add", "url-command", "https://example.test/mcp", "--client-secret")).toBe(0);
    expect(stderr).toContain("ignored for stdio");
    expect(stderr).toContain("looks like a URL");
    expect((await loadEnabledMcpConfig(project)).mcpServers["url-command"]?.type).toBe("stdio");
  });
  test.each([
    '{"command":"fixture-server"}',
    '{"type":"http","url":"https://example.test/mcp"}',
    '{"type":"sse","url":"https://example.test/sse"}',
    '{"type":"ws","url":"ws://example.test/mcp"}',
  ])("add-json accepts a runtime configuration %s", async (raw) => {
    expect(await run("add-json", "sample", raw)).toBe(0);
    expect((await loadEnabledMcpConfig(project)).mcpServers.sample).toBeDefined();
    expect(stdout).toContain("to local config");
  });
  test.each([
    "{",
    "null",
    "[]",
    '{"type":"stdio"}',
    '{"command":"server","args":[1]}',
    '{"type":"http","url":"url","headers":{"X-Key":1}}',
  ])("rejects invalid add-json %s", async (raw) => {
    expect(await run("add-json", "sample", raw)).toBe(1);
    expect(existsSync(mcpConfigPath(project, "local"))).toBe(false);
  });
  test("add-json client-secret uses the same private store", async () => {
    process.env.MCP_CLIENT_SECRET = "fixture-secret";
    expect(
      await run(
        "add-json",
        "remote",
        '{"type":"http","url":"https://example.test/mcp","oauth":{"clientId":"fixture"}}',
        "--client-secret",
      ),
    ).toBe(0);
    expect(loadOAuthRecord("remote", "https://example.test/mcp").client?.clientSecret).toBe(
      "fixture-secret",
    );
    expect(stdout).not.toContain("fixture-secret");
  });
  test.each([
    "invalid.name",
    "../invalid",
    "bad name",
  ])("rejects invalid server name %s", async (name) => {
    expect(await run("add", name, "server")).toBe(1);
    expect(stderr).toContain("Names can only contain");
  });
  test("preserves prototype-like server names without mutating object prototypes", async () => {
    expect(await run("add", "__proto__", "server")).toBe(0);
    expect(Object.hasOwn((await loadEnabledMcpConfig(project)).mcpServers, "__proto__")).toBe(true);
  });
  test("scoped removal preserves other endpoints' credentials and shared surviving identity", async () => {
    const userUrl = "https://example.test/user-mcp";
    const localUrl = "https://example.test/local-mcp";
    process.env.MCP_CLIENT_SECRET = "fixture-user-secret";
    expect(
      await run(
        "add",
        "shared",
        userUrl,
        "-t",
        "http",
        "-s",
        "user",
        "--client-id",
        "fixture-client",
        "--client-secret",
      ),
    ).toBe(0);
    process.env.MCP_CLIENT_SECRET = "fixture-local-secret";
    expect(
      await run(
        "add",
        "shared",
        localUrl,
        "-t",
        "http",
        "--client-id",
        "fixture-client",
        "--client-secret",
      ),
    ).toBe(0);
    expect(await run("remove", "shared", "-s", "local")).toBe(0);
    expect(loadOAuthRecord("shared", localUrl)).toEqual({});
    expect(loadOAuthRecord("shared", userUrl).client?.clientSecret).toBe("fixture-user-secret");
    expect(await run("add", "shared", "server")).toBe(0);
    expect(await run("remove", "shared", "-s", "local")).toBe(0);
    expect(loadOAuthRecord("shared", userUrl).client?.clientSecret).toBe("fixture-user-secret");
    expect(await run("add", "shared", userUrl, "-t", "http")).toBe(0);
    expect(await run("remove", "shared", "-s", "local")).toBe(0);
    expect(loadOAuthRecord("shared", userUrl).client?.clientSecret).toBe("fixture-user-secret");
  });
  test("refuses duplicate names and ambiguous unscoped removals", async () => {
    expect(await run("add", "duplicate", "server")).toBe(0);
    expect(await run("add", "duplicate", "another")).toBe(1);
    expect(stderr).toContain("already exists");
    expect(await run("add", "duplicate", "another", "-s", "user")).toBe(0);
    expect(await run("remove", "duplicate")).toBe(1);
    expect(stderr).toContain("multiple scopes");
    expect(stderr).toContain("otherside mcp remove");
    expect(await run("remove", "duplicate", "-s", "local")).toBe(0);
    expect((await loadEffectiveMcpConfigWithSources(project)).sources.duplicate?.scope).toBe(
      "user",
    );
  });
  test("removes both user MCP chain entries so an older value cannot reappear", () => {
    const server = { command: "server" };
    json(join(configRoot, "mcp.json"), { mcpServers: { sample: server } });
    json(join(configRoot, ".mcp.json"), { mcpServers: { sample: server } });
    expect(removeMcpServer(project, { name: "sample", scope: "user" })).toHaveLength(2);
  });
  test("fails closed for malformed existing files and invalid environment/header arguments", async () => {
    const path = mcpConfigPath(project, "project");
    writeFileSync(path, "{broken");
    expect(await run("add", "sample", "server", "-s", "project")).toBe(1);
    expect(readFileSync(path, "utf8")).toBe("{broken");
    expect(await run("add", "sample", "server", "-e", "invalid")).toBe(1);
    expect(await run("add", "sample", "https://example.test", "-t", "http", "-H", "invalid")).toBe(
      1,
    );
    expect(await run("add", "sample", "https://example.test", "-t", "http", "-H", ": value")).toBe(
      1,
    );
  });
  test("locates inherited project definitions and only removes the nearest source", async () => {
    const inherited = join(root, ".mcp.json");
    json(inherited, { keep: true, mcpServers: { sample: { command: "ancestor-server" } } });
    chmodSync(inherited, 0o640);
    expect(await run("get", "sample")).toBe(0);
    expect(stdout).toContain("inherited project config");
    expect(stdout).toContain(inherited);
    expect(await run("remove", "sample")).toBe(0);
    expect(stdout).toContain(`File modified: ${inherited}`);
    expect(JSON.parse(readFileSync(inherited, "utf8"))).toEqual({ keep: true, mcpServers: {} });
    // Windows does not retain POSIX owner/group permission bits.
    if (process.platform !== "win32") expect(statSync(inherited).mode & 0o777).toBe(0o640);
    json(inherited, { mcpServers: { sample: { command: "ancestor-server" } } });
    json(join(project, ".mcp.json"), { mcpServers: { sample: { command: "nearest-server" } } });
    expect(await run("remove", "sample", "--scope", "project")).toBe(0);
    expect(
      (await loadEffectiveMcpConfigWithSources(project)).config.mcpServers.sample,
    ).toMatchObject({ command: "ancestor-server" });
  });
  test("missing remove/get returns exit 1 with actionable names", async () => {
    expect(await run("get", "missing")).toBe(1);
    expect(stderr).toContain("No MCP servers are configured");
    expect(await run("add", "available", "server")).toBe(0);
    expect(await run("remove", "missing")).toBe(1);
    expect(stderr).toContain("available");
  });
});

describe("MCP health and approvals", () => {
  test("health-checks list/get using runtime clients and closes owned resources", async () => {
    expect(await run("add", "sample", "server")).toBe(0);
    expect(await run("list")).toBe(0);
    expect(stdout).toContain("Connected");
    expect(connected).toEqual(["sample"]);
    expect(closed).toBe(1);
    expect(await run("get", "sample")).toBe(0);
    expect(stdout).toContain("Type: stdio");
    expect(stdout).toContain('otherside mcp remove "sample" -s local');
  });
  test("disabled and rejected project servers never connect", async () => {
    addMcpServer(project, { name: "disabled", scope: "local", config: { command: "server" } });
    addMcpServer(project, { name: "rejected", scope: "project", config: { command: "server" } });
    await disableMcpServer(project, "disabled");
    await rejectProjectMcpServer(project, "rejected");
    expect(await run("list")).toBe(0);
    expect(stdout).toContain("Disabled for this project");
    expect(stdout).not.toContain("rejected:");
    expect(await run("get", "rejected")).toBe(0);
    expect(stdout).toContain("Rejected");
    expect(connected).toEqual([]);
  });
  test("applies enterprise URL and command policies after exactly one environment expansion", async () => {
    process.env.FIXTURE_MCP_ENDPOINT = "https://blocked.example.test/mcp";
    process.env.FIXTURE_MCP_EXECUTABLE = "blocked-server";
    process.env.FIXTURE_MCP_ARGUMENT = "blocked-value";
    json(join(configRoot, "managed-settings.json"), {
      deniedMcpServers: [
        { serverUrl: "https://blocked.example.test/*" },
        { serverCommand: ["blocked-server", "--arg", "blocked-value"] },
      ],
    });
    expect(await run("add", "remote", "${FIXTURE_MCP_ENDPOINT}", "-t", "http")).toBe(1);
    expect(
      await run(
        "add",
        "process",
        "${FIXTURE_MCP_EXECUTABLE}",
        "--",
        "--arg",
        "${FIXTURE_MCP_ARGUMENT}",
      ),
    ).toBe(1);
    json(mcpConfigPath(project, "user"), {
      mcpServers: { remote: { type: "http", url: "${FIXTURE_MCP_ENDPOINT}" } },
    });
    expect((await loadEnabledMcpConfig(project)).mcpServers).toEqual({});
    expect(await run("list")).toBe(0);
    expect(stdout).toContain("Blocked by enterprise policy");
    expect(connected).toEqual([]);
    expect((await loadMcpRows())[0]?.inspection.status).toBe("disabled");
    process.env.FIXTURE_MCP_INDIRECT = "${FIXTURE_MCP_EXECUTABLE}";
    const expanded = expandServerEnvironment({
      type: "stdio",
      command: "${FIXTURE_MCP_INDIRECT}",
      args: [],
    });
    expect(expandServerEnvironment(expanded)).toBe(expanded);
    expect(expanded).toMatchObject({ command: "${FIXTURE_MCP_EXECUTABLE}" });
  });
  test("enterprise policy blocks adds and panel/terminal health probes", async () => {
    json(join(configRoot, "managed-settings.json"), {
      deniedMcpServers: [{ serverName: "blocked" }],
    });
    expect(await run("add", "blocked", "server")).toBe(1);
    json(mcpConfigPath(project, "user"), { mcpServers: { blocked: { command: "server" } } });
    expect(await run("list")).toBe(0);
    expect(stdout).toContain("Blocked by enterprise policy");
    expect(connected).toEqual([]);
    expect((await loadMcpRows())[0]?.inspection.status).toBe("disabled");
    expect(connected).toEqual([]);
  });
  test("connection failures and authentication failures are health results, not command errors", async () => {
    addMcpServer(project, { name: "sample", scope: "local", config: { command: "server" } });
    setMcpClientSpawnerForTests(async () => {
      throw new Error("fixture connection failure");
    });
    expect(await run("list")).toBe(0);
    expect(stdout).toContain("Failed to connect");
    setMcpClientSpawnerForTests(async () => {
      throw new UnauthorizedError({
        message: "fixture",
        challenge: { resourceMetadataUrl: null, scope: null },
      });
    });
    expect(await run("get", "sample")).toBe(0);
    expect(stdout).toContain("Needs authentication");
  });
  test("health errors cannot echo an OAuth token even without a credential label", async () => {
    const endpoint = "https://example.test/mcp";
    addMcpServer(project, {
      name: "sample",
      scope: "local",
      config: { type: "http", url: endpoint },
    });
    await patchOAuthRecord(
      "sample",
      { token: { accessToken: "fixture-unlabelled-token", tokenType: "Bearer", obtainedAt: 1 } },
      endpoint,
    );
    setMcpClientSpawnerForTests(async () => {
      throw new Error("server rejected fixture-unlabelled-token");
    });
    expect(await run("get", "sample")).toBe(0);
    expect(stdout).not.toContain("fixture-unlabelled-token");
    expect(stdout).toContain("[REDACTED]");
  });
  test("reset clears this project's choices but leaves shared/user approvals in force", async () => {
    addMcpServer(project, { name: "pending", scope: "project", config: { command: "server" } });
    await approveProjectMcpServer(project, "pending", true);
    expect(await run("reset-project-choices")).toBe(0);
    expect(await readProjectMcpServerStatus(project, "pending")).toBe("pending");
    expect(stdout).toContain("next time you start otherside");
    json(join(configRoot, "settings.json"), { enabledMcpjsonServers: ["pending"] });
    await resetProjectMcpChoices(project);
    expect(await readProjectMcpServerStatus(project, "pending")).toBe("approved");
  });
  test("reset refuses to overwrite malformed local settings", async () => {
    const path = mcpConfigPath(project, "local");
    writeFileSync(path, "{broken");
    expect(await run("reset-project-choices")).toBe(1);
    expect(readFileSync(path, "utf8")).toBe("{broken");
  });
  test("list and panels observe the exact same inventory", async () => {
    addMcpServer(project, { name: "sample", scope: "local", config: { command: "server" } });
    const states = await loadMcpServerStates(project);
    const rows = await loadMcpRows();
    expect(
      rows.map((row) => ({ name: row.name, config: row.config, scope: row.source?.scope })),
    ).toEqual(
      states.map((row) => ({ name: row.name, config: row.config, scope: row.source.scope })),
    );
  });
  test("masking protects headers, env values, URL credentials, and credential-bearing arguments", () => {
    const masked = maskMcpConfig({
      type: "stdio",
      command: "server",
      args: ["--token", "fixture-secret", "--api-key=fixture-other"],
      env: { API_KEY: "fixture-secret" },
    });
    expect(JSON.stringify(masked)).not.toContain("fixture-secret");
    expect(JSON.stringify(masked)).not.toContain("fixture-other");
    expect(redactMcpText("https://fixture:secret@example.test/mcp?token=hidden#secret")).toBe(
      "https://example.test/mcp",
    );
  });
  test("credential storage mutations preserve unrelated data", async () => {
    await patchOAuthRecord("first", { client: { clientId: "first" } });
    await patchOAuthRecord("second", { client: { clientId: "second" } });
    expect(loadOAuthRecord("first").client?.clientId).toBe("first");
    expect(loadOAuthRecord("second").client?.clientId).toBe("second");
  });
});

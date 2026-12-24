import { describe, expect, test } from "bun:test";
import { parseArgs, terminalCommandHelp } from "@/modes/args.ts";

function parse(...args: string[]) {
  return parseArgs(["bun", "otherside", ...args]);
}

function commandCases(rows: string[][]): { args: string[] }[] {
  return rows.map((args) => ({ args }));
}

describe("MCP terminal argument routing", () => {
  test("defaults add and add-json to local scope", () => {
    expect(parse("mcp", "add", "sample", "server")).toEqual({
      kind: "mcp",
      command: { action: "add", positionals: ["sample", "server"], options: { scope: "local" } },
    });
    expect(parse("mcp", "add-json", "sample", '{"command":"server"}')).toMatchObject({
      kind: "mcp",
      command: { options: { scope: "local" } },
    });
  });
  test("keeps equals signs inside attached short option values", () => {
    expect(
      parse("mcp", "add", "sample", "server", "-eKEY=value=two", "-HAuthorization: fixture=value"),
    ).toMatchObject({
      kind: "mcp",
      command: { options: { env: ["KEY=value=two"], header: ["Authorization: fixture=value"] } },
    });
  });
  test.each([
    "-eKEY=value",
    "--env=KEY=value",
    "-HX-Name:value",
    "--header=X-Name:value",
  ])("attached variadic %s leaves following positional arguments intact", (option) => {
    expect(parse("mcp", "add", option, "sample", "server")).toMatchObject({
      kind: "mcp",
      command: { positionals: ["sample", "server"] },
    });
  });
  test("parses a negative callback port for numeric validation", () => {
    expect(
      parse(
        "mcp",
        "add",
        "sample",
        "https://example.test/mcp",
        "-t",
        "http",
        "--callback-port",
        "-1",
      ),
    ).toMatchObject({ kind: "mcp", command: { options: { callbackPort: "-1" } } });
  });
  test("preserves subprocess flags and version/help after --", () => {
    expect(
      parse(
        "mcp",
        "add",
        "sample",
        "-e",
        "KEY=value=two",
        "OTHER=",
        "--",
        "server",
        "--help",
        "--version",
        "-v",
        "--scope",
        "subprocess",
      ),
    ).toMatchObject({
      kind: "mcp",
      command: {
        positionals: ["sample", "server", "--help", "--version", "-v", "--scope", "subprocess"],
        options: { scope: "local", env: ["KEY=value=two", "OTHER="] },
      },
    });
  });
  test("parses every remote option and repeated variadic headers", () => {
    expect(
      parse(
        "mcp",
        "add",
        "-s",
        "user",
        "-t",
        "http",
        "remote",
        "https://example.test/mcp",
        "-H",
        "X-One: one",
        "X-Two: two",
        "--header",
        "Authorization: fixture",
        "--client-id",
        "client",
        "--client-secret",
        "--callback-port",
        "8123",
      ),
    ).toMatchObject({
      kind: "mcp",
      command: {
        options: {
          scope: "user",
          transport: "http",
          header: ["X-One: one", "X-Two: two", "Authorization: fixture"],
          clientId: "client",
          clientSecret: true,
          callbackPort: "8123",
        },
      },
    });
  });
  test.each(["stdio", "sse", "http", "streamable-http"])("accepts %s transport", (transport) => {
    expect(parse("mcp", "add", "sample", "server", `--transport=${transport}`)).toMatchObject({
      kind: "mcp",
      command: { options: { transport } },
    });
  });
  test.each([
    "local",
    "user",
    "project",
  ])("accepts %s scope with equals and attached short flags", (scope) => {
    expect(parse("mcp", "add", "sample", "server", `--scope=${scope}`)).toMatchObject({
      kind: "mcp",
      command: { options: { scope } },
    });
    expect(parse("mcp", "remove", "sample", `-s${scope}`)).toMatchObject({
      kind: "mcp",
      command: { options: { scope } },
    });
  });
  test.each(["list", "reset-project-choices"])("routes %s without UI", (action) => {
    expect(parse("mcp", action)).toEqual({
      kind: "mcp",
      command: { action, positionals: [], options: {} },
    });
  });
  test("remove and get do not default scope", () => {
    expect(parse("mcp", "remove", "sample")).toMatchObject({
      kind: "mcp",
      command: { options: {} },
    });
    expect(parse("mcp", "get", "sample")).toMatchObject({
      kind: "mcp",
      command: { action: "get", positionals: ["sample"] },
    });
  });
  test("add-json accepts client-secret", () => {
    expect(
      parse("mcp", "add-json", "sample", "{}", "--client-secret", "--scope", "project"),
    ).toMatchObject({
      kind: "mcp",
      command: { options: { scope: "project", clientSecret: true } },
    });
  });
  test.each(
    commandCases([
      ["add"],
      ["add", "sample"],
      ["add-json"],
      ["add-json", "sample"],
      ["remove"],
      ["get"],
      ["add", "sample", "server", "--scope"],
      ["add", "sample", "server", "-t"],
      ["add", "sample", "server", "-e"],
      ["add", "sample", "server", "-H"],
      ["add", "sample", "server", "--client-id"],
      ["add", "sample", "server", "--callback-port"],
    ]),
  )("rejects missing arguments %j", ({ args }) => {
    expect(parse("mcp", ...args)).toMatchObject({ kind: "error", code: 1 });
  });
  test.each(
    commandCases([
      ["add", "sample", "server", "--scope", "managed"],
      ["remove", "sample", "--scope", "invalid"],
      ["add", "sample", "server", "--transport", "ws"],
      ["get", "sample", "--json"],
      ["list", "extra"],
      ["add", "sample", "server", "--xaa"],
    ]),
  )("rejects invalid options %j", ({ args }) => {
    expect(parse("mcp", ...args)).toMatchObject({ kind: "error", code: 1 });
  });
});

describe("plugin terminal argument routing", () => {
  test("parses init alias and all scaffold options", () => {
    expect(
      parse(
        "plugins",
        "new",
        "sample",
        "--description",
        "A fixture",
        "--author",
        "Fixture Author",
        "--author-email",
        "fixture@example.test",
        "--with",
        "skills",
        "agents",
        "-f",
      ),
    ).toEqual({
      kind: "plugin",
      command: {
        action: "init",
        marketplace: false,
        positionals: ["sample"],
        options: {
          description: "A fixture",
          author: "Fixture Author",
          authorEmail: "fixture@example.test",
          with: ["skills", "agents"],
          force: true,
        },
      },
    });
  });
  test("parses validation options", () => {
    expect(
      parse("plugin", "validate", ".", "--strict", "--json", "--profile", "directory"),
    ).toMatchObject({
      kind: "plugin",
      command: { options: { strict: true, json: true, profile: "directory" } },
    });
  });
  test("parses list options", () => {
    expect(parse("plugin", "list", "--json", "--available")).toMatchObject({
      kind: "plugin",
      command: { action: "list", options: { json: true, available: true } },
    });
  });
  test("parses every install option", () => {
    expect(
      parse(
        "plugin",
        "i",
        "sample@fixture",
        "-s",
        "project",
        "--config",
        "first=one",
        "--config=second=two",
        "-y",
        "--json",
        "--registry",
        "https://registry.example.test",
        "--marketplace",
        "./fixture",
      ),
    ).toMatchObject({
      kind: "plugin",
      command: {
        action: "install",
        options: {
          scope: "project",
          config: ["first=one", "second=two"],
          yes: true,
          json: true,
          registry: "https://registry.example.test",
          marketplace: "./fixture",
        },
      },
    });
  });
  test("parses accept-command and update managed scope", () => {
    expect(
      parse(
        "plugin",
        "update",
        "sample",
        "--scope",
        "managed",
        "--accept-command",
        "fixture-digest",
        "--json",
      ),
    ).toMatchObject({
      kind: "plugin",
      command: { options: { scope: "managed", acceptCommand: "fixture-digest", json: true } },
    });
  });
  test("install and uninstall default user; enable/disable/update auto-detect", () => {
    for (const action of ["install", "uninstall"])
      expect(parse("plugin", action, "sample")).toMatchObject({
        kind: "plugin",
        command: { options: { scope: "user" } },
      });
    for (const action of ["enable", "disable", "update"])
      expect(parse("plugin", action, "sample")).toMatchObject({
        kind: "plugin",
        command: { options: {} },
      });
  });
  test.each(["uninstall", "remove", "rm"])("normalizes %s and its options", (action) => {
    expect(
      parse(
        "plugin",
        action,
        "sample",
        "--keep-data",
        "--prune",
        "--yes",
        "--json",
        "--scope=local",
      ),
    ).toMatchObject({
      kind: "plugin",
      command: {
        action: "uninstall",
        options: { scope: "local", keepData: true, prune: true, yes: true, json: true },
      },
    });
  });
  test("supports optional disable target and all", () => {
    expect(parse("plugin", "disable", "--all", "--json")).toMatchObject({
      kind: "plugin",
      command: { positionals: [], options: { all: true, json: true } },
    });
    expect(parse("plugin", "enable", "sample", "-s", "local", "--json")).toMatchObject({
      kind: "plugin",
      command: { options: { scope: "local", json: true } },
    });
  });
  test.each([
    "init",
    "validate",
    "install",
    "uninstall",
    "enable",
    "update",
  ])("rejects missing %s operand", (action) => {
    expect(parse("plugin", action)).toMatchObject({ kind: "error", code: 1 });
  });
  test.each([
    "init",
    "validate",
    "list",
    "install",
    "uninstall",
    "enable",
    "disable",
    "update",
  ])("rejects unknown %s option", (action) => {
    expect(parse("plugin", action, "--unknown")).toMatchObject({ kind: "error", code: 1 });
  });
  test.each(["install", "uninstall", "enable", "disable"])("rejects invalid %s scope", (action) => {
    expect(parse("plugin", action, "sample", "--scope", "managed")).toMatchObject({
      kind: "error",
      code: 1,
    });
  });
  test.each(["install", "update"])("rejects consent option conflicts for %s", (action) => {
    expect(parse("plugin", action, "sample", "--yes", "--accept-command", "digest")).toMatchObject({
      kind: "error",
      code: 1,
    });
  });
});

describe("marketplace terminal argument routing", () => {
  test("parses add options", () => {
    expect(
      parse(
        "plugin",
        "marketplace",
        "add",
        "./fixture",
        "--sparse",
        ".claude-plugin",
        "plugins",
        "--scope",
        "local",
        "--json",
      ),
    ).toMatchObject({
      kind: "plugin",
      command: {
        marketplace: true,
        action: "add",
        options: { sparse: [".claude-plugin", "plugins"], scope: "local", json: true },
      },
    });
    expect(parse("plugins", "marketplace", "add", "./fixture")).toMatchObject({
      kind: "plugin",
      command: { options: { scope: "user" } },
    });
  });
  test.each(["list", "update"])("parses %s with optional update name", (action) => {
    expect(parse("plugin", "marketplace", action, "--json")).toMatchObject({
      kind: "plugin",
      command: { marketplace: true, action, options: { json: true } },
    });
  });
  test("parses scoped remove alias and named update", () => {
    expect(
      parse("plugin", "marketplace", "rm", "fixture", "--scope", "project", "--json"),
    ).toMatchObject({
      kind: "plugin",
      command: { action: "remove", options: { scope: "project", json: true } },
    });
    expect(parse("plugin", "marketplace", "update", "fixture")).toMatchObject({
      kind: "plugin",
      command: { positionals: ["fixture"], options: {} },
    });
  });
  test.each(["add", "remove"])("rejects missing %s operand", (action) => {
    expect(parse("plugin", "marketplace", action)).toMatchObject({ kind: "error", code: 1 });
  });
  test.each(["add", "remove"])("rejects invalid %s scope", (action) => {
    expect(parse("plugin", "marketplace", action, "fixture", "--scope", "managed")).toMatchObject({
      kind: "error",
      code: 1,
    });
  });
});

describe("terminal option arity", () => {
  test.each(
    commandCases([
      ["plugin", "init", "sample", "--description"],
      ["plugin", "init", "sample", "--author"],
      ["plugin", "init", "sample", "--author-email"],
      ["plugin", "init", "sample", "--with"],
      ["plugin", "validate", ".", "--profile"],
      ["plugin", "install", "sample", "--config"],
      ["plugin", "install", "sample", "--registry"],
      ["plugin", "install", "sample", "--marketplace"],
      ["plugin", "install", "sample", "--accept-command"],
      ["plugin", "update", "sample", "--accept-command"],
      ["plugin", "marketplace", "add", "fixture", "--sparse"],
      ["plugin", "marketplace", "add", "fixture", "--scope"],
      ["plugin", "marketplace", "remove", "fixture", "--scope"],
    ]),
  )("rejects missing option value %j", ({ args }) => {
    expect(parse(...args)).toMatchObject({
      kind: "error",
      code: 1,
      message: expect.stringContaining("argument missing"),
    });
  });
  test("does not accept values for boolean options or undeclared marketplace short scope", () => {
    expect(parse("plugin", "list", "--json=yes")).toMatchObject({ kind: "error", code: 1 });
    expect(parse("plugin", "marketplace", "add", "fixture", "-slocal")).toMatchObject({
      kind: "error",
      code: 1,
    });
  });
});

describe("terminal subcommand help", () => {
  test.each([
    "mcp",
    "plugin",
    "plugin marketplace",
    "mcp add",
    "plugin install",
  ])("shows %s help", (topic) => {
    const help = terminalCommandHelp(topic);
    expect(help).toContain(`Usage: otherside ${topic}`);
    expect(help).not.toContain("claude");
    expect(help).not.toContain("--xaa");
    expect(help).not.toContain("add-from-");
    expect(help).not.toMatch(/^\s+serve(?:\s|$)/m);
  });
  test("routes nested help instead of root help", () => {
    expect(parse("mcp", "add", "--help")).toEqual({ kind: "help", topic: "mcp add" });
    expect(parse("plugin", "marketplace", "--help")).toEqual({
      kind: "help",
      topic: "plugin marketplace",
    });
    expect(parse("mcp", "help", "get")).toEqual({ kind: "help", topic: "mcp get" });
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewFolderTrust } from "@/engine/folder-trust/held-content.ts";
import { setPathTrusted } from "@/kernel/config/project-trust.ts";
import { canonicalizeCwd } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

let root: string;
let folder: string;
let priorConfigDir: string | undefined;

function projectFile(): string {
  return join(folder, ".otherside", "settings.json");
}

function writeProject(hookCommand: string): void {
  writeFileSync(
    projectFile(),
    JSON.stringify({
      hooks: {
        sessionStart: [{ matcher: "", hooks: [{ type: "command", command: hookCommand }] }],
        userPromptSubmit: [{ matcher: "*", type: "http", url: "https://hooks.example/notify" }],
      },
      permissions: {
        allow: ["Bash(make:*)"],
        deny: ["Bash(rm:*)"],
        additionalDirectories: ["/placeholder/shared"],
      },
      enabledPlugins: { "on@market": true, "off@market": false },
      enabledMcpjsonServers: ["placeholder-server"],
      enableAllProjectMcpServers: true,
    }),
  );
}

beforeEach(() => {
  root = canonicalizeCwd(mkdtempSync(join(tmpdir(), "otherside-held-content-")));
  folder = join(root, "folder");
  mkdirSync(join(folder, ".otherside", "agents"), { recursive: true });
  priorConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  writeProject("echo started");
  writeFileSync(
    join(folder, ".otherside", "agents", "reviewer.md"),
    "---\ndescription: Reviews\npermissionMode: yolo\nmcpServers:\n  - placeholder-server\n---\nReview.\n",
  );
  writeFileSync(
    join(folder, ".otherside", "agents", "plain.md"),
    "---\ndescription: Plain\ntools: Read\n---\nRead.\n",
  );
  writeFileSync(join(folder, ".otherside", "settings.local.json"), '{"hooks":{}}');
});

afterEach(() => {
  if (priorConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = priorConfigDir;
  removeScratch(root);
});

describe("what a folder carries that waits for trust", () => {
  test("lists every hook in event order, every allow rule, extra folder, plugin switched on, agent and server approval", () => {
    const path = projectFile();
    const review = reviewFolderTrust(folder);
    expect(review.folder).toBe(folder);
    expect(review.trusted).toBe(false);
    expect(review.items).toEqual([
      {
        kind: "hook",
        path,
        event: "userPromptSubmit",
        matcher: "*",
        type: "http",
        url: "https://hooks.example/notify",
      },
      {
        kind: "hook",
        path,
        event: "sessionStart",
        matcher: "",
        type: "command",
        command: "echo started",
      },
      { kind: "allow_rule", path, rule: "Bash(make:*)" },
      { kind: "extra_folder", path, folder: "/placeholder/shared" },
      { kind: "plugin_enabled", path, plugin: "on@market" },
      {
        kind: "server_approval",
        path,
        key: "enabledMcpjsonServers",
        server: "placeholder-server",
      },
      { kind: "server_approval", path, key: "enableAllProjectMcpServers" },
      {
        kind: "agent",
        path: join(folder, ".otherside", "agents", "reviewer.md"),
        name: "reviewer",
        sets: ["permissionMode", "mcpServers"],
      },
    ]);
    expect(review.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  test("does not present personal settings as the folder's settings when their paths coincide", () => {
    process.env.OTHERSIDE_CONFIG_DIR = join(folder, ".otherside");
    const review = reviewFolderTrust(folder);
    expect(review.items.some((item) => item.path === projectFile())).toBe(false);
    expect(review.items.some((item) => item.kind === "agent")).toBe(true);
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    expect(reviewFolderTrust(folder).items.some((item) => item.kind === "allow_rule")).toBe(true);
  });

  test("the digest changes when a hook's command changes and not otherwise", async () => {
    const before = reviewFolderTrust(folder).digest;
    await setPathTrusted(folder);
    const trusted = reviewFolderTrust(folder);
    expect(trusted.trusted).toBe(true);
    expect(trusted.digest).toBe(before);
    writeProject("echo started again");
    expect(reviewFolderTrust(folder).digest).not.toBe(before);
  });
});

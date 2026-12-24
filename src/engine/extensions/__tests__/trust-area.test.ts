import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtActionReply, ExtensionConnection } from "@/engine/extensions/index.ts";
import { reviewFolderTrust } from "@/engine/folder-trust/held-content.ts";
import { isOwnKeyTrusted, isPathTrusted, setPathTrusted } from "@/kernel/config/project-trust.ts";
import {
  closeTestConnections,
  ExtensionScratch,
  testConnection,
  writeJson,
} from "./extension-fixture.ts";

let scratch: ExtensionScratch;

beforeEach(() => {
  scratch = new ExtensionScratch();
});

afterEach(async () => {
  await closeTestConnections();
  scratch.restore();
});

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync("git", args, { cwd, stdio: "ignore" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed`);
}

function commitAll(repo: string): void {
  git(repo, "add", "-A");
  git(
    repo,
    "-c",
    "user.name=placeholder",
    "-c",
    "user.email=placeholder@example.invalid",
    "commit",
    "-qm",
    "init",
  );
}

/** One or more of every kind of item a folder can hold back, in its project settings and agents. */
function carryEveryKind(folder: string, hookCommand = "echo checked"): void {
  writeJson(join(folder, ".otherside", "settings.json"), {
    hooks: {
      preToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: hookCommand }] }],
      sessionStart: [{ matcher: "", hooks: [{ type: "command", command: "echo started" }] }],
    },
    permissions: {
      allow: ["Bash(make:*)"],
      deny: ["Bash(rm:*)"],
      additionalDirectories: ["/placeholder/shared", "/placeholder/other"],
    },
    enabledPlugins: { "formatter@market": true, "linter@market": false },
    enabledMcpjsonServers: ["files", "docs"],
  });
  mkdirSync(join(folder, ".otherside", "agents"), { recursive: true });
  writeFileSync(
    join(folder, ".otherside", "agents", "reviewer.md"),
    "---\ndescription: Reviews\npermissionMode: yolo\n---\nReview.\n",
  );
}

async function act(
  connection: ExtensionConnection,
  directory: string,
  action: string,
  confirm?: string,
): Promise<ExtActionReply> {
  const outcome = await connection.action({
    area: "trust",
    action,
    directory,
    ...(confirm !== undefined ? { confirm } : {}),
  });
  return outcome.reply;
}

function token(reply: ExtActionReply): string {
  if (reply.outcome !== "confirm") throw new Error(`Expected a confirmation: ${reply.outcome}`);
  return reply.confirmation.token;
}

async function refusalOf(work: Promise<unknown>): Promise<{ reason: string; message: string }> {
  try {
    await work;
  } catch (error) {
    const refusal = error as { reason: string; message: string };
    return { reason: refusal.reason, message: refusal.message };
  }
  throw new Error("Expected a refusal");
}

describe("the trust area's list", () => {
  test("has one row per kind the review holds, in its order, titled with counts", async () => {
    carryEveryKind(scratch.project);
    const { connection } = testConnection();

    const list = await connection.list({ area: "trust", directory: scratch.project });

    expect(
      list.rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        title: row.title,
        description: row.description,
        state: row.state,
        hasDetail: row.hasDetail,
      })),
    ).toEqual([
      {
        id: "hook",
        kind: "trust_item",
        title: "2 hooks",
        description: "echo checked",
        state: { tone: "blocked", label: "Folder not trusted" },
        hasDetail: true,
      },
      {
        id: "allow_rule",
        kind: "trust_item",
        title: "1 allow rule",
        description: "Bash(make:*)",
        state: { tone: "blocked", label: "Folder not trusted" },
        hasDetail: true,
      },
      {
        id: "extra_folder",
        kind: "trust_item",
        title: "2 extra folders",
        description: "/placeholder/shared",
        state: { tone: "blocked", label: "Folder not trusted" },
        hasDetail: true,
      },
      {
        id: "plugin_enabled",
        kind: "trust_item",
        title: "1 plugin switched on by the repository",
        description: "formatter@market",
        state: { tone: "blocked", label: "Folder not trusted" },
        hasDetail: true,
      },
      {
        id: "server_approval",
        kind: "trust_item",
        title: "2 MCP servers approved by the repository",
        description: "files",
        state: { tone: "blocked", label: "Folder not trusted" },
        hasDetail: true,
      },
      {
        id: "agent",
        kind: "trust_item",
        title: "1 agent file that sets its own permission mode, hooks or servers",
        description: join(scratch.project, ".otherside", "agents", "reviewer.md"),
        state: { tone: "blocked", label: "Folder not trusted" },
        hasDetail: true,
      },
    ]);
    expect(list.actions.map((action) => action.id)).toEqual(["trust"]);
    expect(list.notices).toEqual([]);

    await setPathTrusted(scratch.project);
    const trusted = await connection.list({ area: "trust", directory: scratch.project });
    expect(new Set(trusted.rows.map((row) => row.state.label))).toEqual(new Set(["Applied"]));
    expect(trusted.actions.map((action) => action.id)).toEqual(["untrust"]);
  });

  test("the detail carries the review's items and digest", async () => {
    carryEveryKind(scratch.project);
    const { connection } = testConnection();
    const review = reviewFolderTrust(scratch.project);

    const detail = await connection.detail({
      area: "trust",
      id: "allow_rule",
      directory: scratch.project,
    });

    expect(detail.detail).toEqual({
      kind: "trust_review",
      folder: scratch.project,
      trusted: false,
      key: scratch.project,
      digest: review.digest,
      items: review.items,
    });
    const listed = detail.sections.slice(1).flatMap((section) => section.lines ?? []);
    expect(listed).toHaveLength(review.items.length);
    expect(listed.map((line) => line.value)).toContain("/placeholder/other");
  });

  test("a hook's address is shown without its credentials", async () => {
    writeJson(join(scratch.project, ".otherside", "settings.json"), {
      hooks: {
        stop: [{ type: "http", url: "https://placeholder:hunter2@hooks.example.test/ping?key=k1" }],
      },
    });
    const { connection } = testConnection();
    const list = await connection.list({ area: "trust", directory: scratch.project });
    expect(list.rows[0]?.description).toBe("https://hooks.example.test/ping");
  });

  test("a folder that carries nothing says so and can still be trusted", async () => {
    const { connection } = testConnection();
    const list = await connection.list({ area: "trust", directory: scratch.project });
    expect(list.rows).toEqual([]);
    expect(list.empty?.text).toBe("Nothing in this folder needs your trust.");
    const reply = await act(connection, scratch.project, "trust");
    expect(reply).toMatchObject({
      outcome: "confirm",
      confirmation: {
        runs: [],
        summary:
          "Nothing in this folder needs trust today; what it adds later will take effect without asking again.",
      },
    });
  });
});

describe("the trust area's list across folders", () => {
  /** Saved decisions for `folders`, as the user's settings keep them. */
  function saveDecisions(folders: Record<string, boolean>): void {
    writeJson(join(scratch.config, "settings.json"), {
      projects: Object.fromEntries(
        Object.entries(folders).map(([folder, trusted]) => [folder, { trustAccepted: trusted }]),
      ),
    });
  }

  test("lists each saved decision and each known folder once, the untrusted first", async () => {
    carryEveryKind(scratch.project);
    const trusted = join(scratch.root, "trusted");
    const refused = join(scratch.root, "refused");
    const gone = join(scratch.root, "gone");
    const checkout = join(scratch.root, "checkout");
    for (const folder of [trusted, refused, join(checkout, "src")])
      mkdirSync(folder, { recursive: true });
    git(checkout, "init", "-q");
    saveDecisions({ [trusted]: true, [refused]: false, [gone]: true });
    const { connection } = testConnection();

    const list = await connection.list({
      area: "trust",
      folders: [scratch.project, join(checkout, "src"), trusted, join(scratch.root, "missing")],
    });

    expect(list.groups.map((group) => group.label)).toEqual(["Not trusted", "Trusted"]);
    expect(
      list.rows.map((row) => ({
        id: row.id,
        title: row.title,
        group: row.group,
        state: row.state,
        carries: row.source.label,
        actions: row.actions.map((action) => action.id),
      })),
    ).toEqual([
      {
        id: checkout,
        title: "checkout",
        group: "untrusted",
        state: { tone: "off", label: "Not trusted" },
        carries: "Carries nothing that needs trust",
        actions: ["trust"],
      },
      {
        id: scratch.project,
        title: "project",
        group: "untrusted",
        state: {
          tone: "blocked",
          label: "Not trusted",
          detail: "Its own hooks, rules and approvals are not applied.",
        },
        carries:
          "Carries 2 hooks, 1 allow rule, 2 extra folders, 1 plugin switched on, 2 MCP server approvals and 1 agent that sets its own permissions",
        actions: ["trust"],
      },
      {
        id: refused,
        title: "refused",
        group: "untrusted",
        state: { tone: "off", label: "Not trusted" },
        carries: "Carries nothing that needs trust",
        actions: ["trust"],
      },
      {
        id: gone,
        title: "gone",
        group: "trusted",
        state: {
          tone: "attention",
          label: "Folder not found",
          detail: "Its trust is still saved and applies again if the folder comes back.",
        },
        carries: "Carries nothing that needs trust",
        actions: ["untrust"],
      },
      {
        id: trusted,
        title: "trusted",
        group: "trusted",
        state: { tone: "ok", label: "Trusted" },
        carries: "Carries nothing that needs trust",
        actions: ["untrust"],
      },
    ]);
  });

  test("a folder's detail is the review its own trust question shows", async () => {
    carryEveryKind(scratch.project);
    const { connection } = testConnection();
    const review = reviewFolderTrust(scratch.project);

    const detail = await connection.detail({ area: "trust", id: scratch.project });

    expect(detail.row.id).toBe(scratch.project);
    expect(detail.detail).toMatchObject({ kind: "trust_review", digest: review.digest });
    expect(detail.sections.map((section) => section.title)).toEqual([
      "Folder",
      "2 hooks",
      "1 allow rule",
      "2 extra folders",
      "1 plugin switched on by the repository",
      "2 MCP servers approved by the repository",
      "1 agent file that sets its own permission mode, hooks or servers",
    ]);
  });

  test("trusts and stops trusting a folder from its row", async () => {
    carryEveryKind(scratch.project);
    const { connection } = testConnection();
    const onRow = (action: string, confirm?: string) =>
      connection.action({
        area: "trust",
        action,
        id: scratch.project,
        ...(confirm !== undefined ? { confirm } : {}),
      });

    const asked = (await onRow("trust")).reply;
    expect(asked).toMatchObject({ outcome: "confirm", confirmation: { title: "Trust project?" } });
    expect((await onRow("trust", token(asked))).reply).toEqual({
      outcome: "done",
      message: `Trusted ${scratch.project}.`,
      reload: true,
    });
    const listed = await connection.list({ area: "trust" });
    expect(listed.rows.map((row) => [row.id, row.state.label])).toEqual([
      [scratch.project, "Trusted"],
    ]);

    const stop = (await onRow("untrust")).reply;
    await onRow("untrust", token(stop));
    expect(isOwnKeyTrusted(scratch.project)).toBe(false);
  });

  test("an action names its folder, by directory or by row", async () => {
    const { connection } = testConnection();
    expect(await refusalOf(connection.action({ area: "trust", action: "trust" }))).toEqual({
      reason: "needs_directory",
      message: "Choose a folder to change its trust.",
    });
    expect(
      await refusalOf(connection.action({ area: "trust", action: "trust", id: "relative" })),
    ).toMatchObject({ reason: "unknown_row" });
    expect(
      await refusalOf(
        connection.action({
          area: "trust",
          action: "trust",
          id: join(scratch.root, "missing"),
        }),
      ),
    ).toMatchObject({ reason: "not_available" });
  });

  test("with no folder decided or known, says how one gets listed", async () => {
    const { connection } = testConnection();
    const list = await connection.list({ area: "trust" });
    expect(list.rows).toEqual([]);
    expect(list.empty).toEqual({
      title: "No folders yet",
      text: "Open a project here or in the terminal and answer its trust question to see it listed.",
    });
  });
});

describe("trusting a folder from the trust area", () => {
  test("confirms every item verbatim, then trusts the folder", async () => {
    carryEveryKind(scratch.project);
    const { connection } = testConnection();

    const asked = await act(connection, scratch.project, "trust");

    expect(asked).toMatchObject({
      outcome: "confirm",
      confirmation: {
        effect: "execute",
        title: "Trust project?",
        summary:
          "The folder's own hooks, rules and approvals will take effect, here and in the terminal.",
        danger: false,
      },
    });
    if (asked.outcome !== "confirm") throw new Error("Expected a confirmation");
    expect(asked.confirmation.runs.map(({ kind, label, text }) => [kind, label, text])).toEqual([
      ["hook", "Runs on preToolUse matching Bash", "echo checked"],
      ["hook", "Runs on sessionStart", "echo started"],
      ["rule", "Allowed without asking", "Bash(make:*)"],
      ["files", "The agent may read and change files here", "/placeholder/shared"],
      ["files", "The agent may read and change files here", "/placeholder/other"],
      ["plugin", "Switches this plugin on", "formatter@market"],
      ["command", "Approves this MCP server from .mcp.json", "files"],
      ["command", "Approves this MCP server from .mcp.json", "docs"],
      [
        "files",
        "Agent reviewer sets its own permission mode",
        join(scratch.project, ".otherside", "agents", "reviewer.md"),
      ],
    ]);
    expect(isPathTrusted(scratch.project)).toBe(false);

    const done = await act(connection, scratch.project, "trust", token(asked));

    expect(done).toEqual({
      outcome: "done",
      message: `Trusted ${scratch.project}.`,
      reload: true,
    });
    expect(isPathTrusted(scratch.project)).toBe(true);
  });

  test("refuses the confirmation once a hook command in the folder changed", async () => {
    carryEveryKind(scratch.project);
    const { connection } = testConnection();
    const asked = await act(connection, scratch.project, "trust");

    carryEveryKind(scratch.project, "echo changed");

    expect(await refusalOf(act(connection, scratch.project, "trust", token(asked)))).toEqual({
      reason: "stale_confirmation",
      message: "This changed since you reviewed it. Review it again.",
    });
    expect(isPathTrusted(scratch.project)).toBe(false);
  });

  test("refuses the confirmation once the folder's trust is kept somewhere else", async () => {
    const folder = join(scratch.project, "src");
    carryEveryKind(folder);
    const { connection } = testConnection();
    const asked = await act(connection, folder, "trust");

    git(scratch.project, "init", "-q");

    expect(await refusalOf(act(connection, folder, "trust", token(asked)))).toMatchObject({
      reason: "stale_confirmation",
    });
    expect(isPathTrusted(folder)).toBe(false);
  });

  test("trusting a folder inside a checkout trusts the checkout and its linked worktree", async () => {
    const folder = join(scratch.project, "src");
    carryEveryKind(folder);
    git(scratch.project, "init", "-q");
    commitAll(scratch.project);
    const worktree = join(scratch.root, "elsewhere", "feature");
    git(scratch.project, "worktree", "add", "-q", "-b", "feature", worktree);
    const { connection } = testConnection();

    const list = await connection.list({ area: "trust", directory: folder });
    expect(list.notices).toEqual([
      {
        tone: "attention",
        text: `Trust is kept for ${scratch.project}, the checkout this folder belongs to.`,
      },
    ]);
    const asked = await act(connection, folder, "trust");
    if (asked.outcome !== "confirm") throw new Error("Expected a confirmation");
    expect(asked.confirmation.title).toBe("Trust project?");
    await act(connection, folder, "trust", token(asked));

    expect(isOwnKeyTrusted(scratch.project)).toBe(true);
    expect(isPathTrusted(worktree)).toBe(true);
  });

  test("the home folder is offered, but cannot be trusted", () => {
    const fixture = JSON.stringify(join(import.meta.dir, "extension-fixture.ts"));
    const probe = `
      import { testConnection, closeTestConnections } from ${fixture};
      const { connection } = testConnection();
      const home = ${JSON.stringify(scratch.project)};
      const list = await connection.list({ area: "trust", directory: home });
      let refused = null;
      try { await connection.action({ area: "trust", action: "trust", directory: home }); }
      catch (error) { refused = error.reason; }
      await closeTestConnections();
      console.log(JSON.stringify({ actions: list.actions, refused }));
    `;
    const result = spawnSync(process.execPath, ["-e", probe], {
      env: {
        ...process.env,
        HOME: scratch.project,
        USERPROFILE: scratch.project,
        OTHERSIDE_CONFIG_DIR: scratch.config,
      },
      encoding: "utf8",
    });
    expect(JSON.parse(result.stdout.trim())).toEqual({
      actions: [
        {
          id: "trust",
          label: "Trust this folder…",
          effect: "execute",
          tone: "primary",
          disabled:
            "Your home folder cannot be trusted as a whole. Open a project folder inside it.",
        },
      ],
      refused: "not_available",
    });
  });
});

describe("stopping trusting a folder from the trust area", () => {
  test("is offered only on the folder its trust is kept for, and keeps a folder above trusted", async () => {
    const child = join(scratch.project, "child");
    mkdirSync(child);
    await setPathTrusted(scratch.project);
    const { connection } = testConnection();

    const throughParent = await connection.list({ area: "trust", directory: child });
    expect(throughParent.actions).toEqual([]);
    expect(await refusalOf(act(connection, child, "untrust"))).toMatchObject({
      reason: "not_available",
    });

    await setPathTrusted(child);
    const asked = await act(connection, child, "untrust");
    expect(asked).toMatchObject({
      outcome: "confirm",
      confirmation: { effect: "change", danger: true, title: "Stop trusting child?" },
    });
    expect(await act(connection, child, "untrust", token(asked))).toEqual({
      outcome: "done",
      message: `Stopped trusting ${child}.`,
      reload: true,
    });

    expect(isOwnKeyTrusted(child)).toBe(false);
    expect(isOwnKeyTrusted(scratch.project)).toBe(true);
  });
});

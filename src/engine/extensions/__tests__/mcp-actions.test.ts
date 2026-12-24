import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtActionReply, ExtensionConnection, ExtRow } from "@/engine/extensions/index.ts";
import { closeAllClients } from "@/kernel/mcp/client/registry.ts";
import {
  closeTestConnections,
  ExtensionScratch,
  MARKER_SERVER,
  type RecordingPort,
  testConnection,
  writeJson,
} from "./extension-fixture.ts";

let scratch: ExtensionScratch;
let connection: ExtensionConnection;
let port: RecordingPort;

beforeEach(() => {
  scratch = new ExtensionScratch();
  ({ connection, port } = testConnection());
});

afterEach(async () => {
  await closeTestConnections();
  await closeAllClients();
  scratch.restore();
});

function localFile(): string {
  return join(scratch.project, ".otherside", "settings.local.json");
}

function readLocal(): Record<string, unknown> {
  return JSON.parse(readFileSync(localFile(), "utf8"));
}

async function row(title: string): Promise<ExtRow> {
  const found = (await connection.list({ area: "mcp", directory: scratch.project })).rows.find(
    (candidate) => candidate.title === title,
  );
  if (!found) throw new Error(`No row ${title}`);
  return found;
}

async function act(title: string, action: string, confirm?: string) {
  const { id } = await row(title);
  return connection.action({
    area: "mcp",
    action,
    id,
    directory: scratch.project,
    ...(confirm ? { confirm } : {}),
  });
}

/** Runs the action through its confirmation and the work it starts, and returns its final reply. */
async function confirmed(title: string, action: string): Promise<ExtActionReply> {
  const asked = (await act(title, action)).reply;
  if (asked.outcome !== "confirm") throw new Error(`Expected a confirmation, got ${asked.outcome}`);
  const { reply, afterReply } = await act(title, action, asked.confirmation.token);
  afterReply?.();
  if (reply.outcome === "started") await port.finished(reply.operation.id);
  return reply;
}

describe("MCP server actions", () => {
  test("disable writes the local file; enable asks, then undoes it and checks the server", async () => {
    writeJson(localFile(), { mcpServers: { files: scratch.markerServer() }, theme: "dark" });

    expect((await act("files", "disable")).reply).toEqual({ outcome: "done", reload: true });
    expect(readLocal()).toMatchObject({ disabledMcpServers: ["files"], theme: "dark" });
    expect((await row("files")).state.label).toBe("Disabled");

    const asked = (await act("files", "enable")).reply;
    expect(asked).toMatchObject({
      outcome: "confirm",
      confirmation: { title: 'Enable "files"?', effect: "execute", confirmLabel: "Enable" },
    });
    expect(readLocal()).toHaveProperty("disabledMcpServers");

    const reply = await confirmed("files", "enable");
    expect(reply).toMatchObject({ outcome: "started", operation: { title: "Checking files" } });
    expect(readLocal()).not.toHaveProperty("disabledMcpServers");
    expect((await row("files")).state.label).toBe("Connected");
  });

  test("a project's server asks to be used, records the approval locally, and can be rejected", async () => {
    writeJson(join(scratch.project, ".mcp.json"), {
      mcpServers: { repo: scratch.markerServer(), other: { command: "fixture-other" } },
    });

    const asked = (await act("repo", "approve")).reply;
    expect(asked).toMatchObject({
      outcome: "confirm",
      confirmation: {
        title: 'Use the server "repo" from this project?',
        warnings: ["This command comes from the repository, not from you."],
      },
    });
    expect(scratch.starts()).toEqual([]);
    await confirmed("repo", "approve");
    expect(readLocal()).toMatchObject({ enabledMcpjsonServers: ["repo"] });
    expect(scratch.starts()).toHaveLength(1);

    expect((await act("other", "reject")).reply).toEqual({ outcome: "done", reload: false });
    expect(readLocal()).toMatchObject({ disabledMcpjsonServers: ["other"] });
    expect((await row("other")).state.label).toBe("Rejected");
  });

  test("remove asks as a danger, deletes the one entry and keeps the rest of the file", async () => {
    writeJson(join(scratch.config, "mcp.json"), {
      mcpServers: { files: { command: "fixture-files" }, kept: { command: "fixture-kept" } },
      note: "kept",
    });
    const asked = (await act("files", "remove")).reply;
    expect(asked).toMatchObject({
      outcome: "confirm",
      confirmation: {
        title: 'Remove "files"?',
        effect: "change",
        danger: true,
        warnings: ["Open conversations keep the server until they are reloaded."],
      },
    });
    expect(await confirmed("files", "remove")).toEqual({
      outcome: "done",
      message: 'Removed MCP server "files" from user config',
      reload: true,
    });
    expect(JSON.parse(readFileSync(join(scratch.config, "mcp.json"), "utf8"))).toEqual({
      mcpServers: { kept: { command: "fixture-kept" } },
      note: "kept",
    });
  });

  test("an action not offered in the row's state is refused and changes nothing", async () => {
    writeJson(join(scratch.project, ".mcp.json"), { mcpServers: { repo: { command: "fixture" } } });
    await expect(act("repo", "disable")).rejects.toMatchObject({
      reason: "not_available",
      message: "Disable is not available for this item now.",
    });
    await expect(act("repo", "sign_in")).rejects.toMatchObject({
      reason: "not_available",
      message: "Sign in is not available for this item now.",
    });
    await expect(act("repo", "rename")).rejects.toMatchObject({ reason: "unknown_action" });
    expect(port.changes).toEqual([]);
    expect(port.operations).toEqual([]);
  });

  test("a server the policy denies refuses every change with the policy's reason", async () => {
    writeJson(join(scratch.config, "managed-settings.json"), {
      deniedMcpServers: [{ serverName: "files" }],
    });
    writeJson(localFile(), { mcpServers: { files: { command: "fixture-files" } } });
    for (const action of ["remove", "disable", "check"])
      await expect(act("files", action)).rejects.toMatchObject({ reason: "policy" });
    expect((await act("files", "open_file")).reply).toEqual({
      outcome: "done",
      open: { path: localFile(), kind: "file" },
      reload: false,
    });
  });

  test("check all reports progress per server and ends with the counts", async () => {
    writeJson(localFile(), {
      mcpServers: {
        files: scratch.markerServer(),
        broken: { command: join(scratch.root, "missing-server") },
      },
    });
    const { reply, afterReply } = await connection.action({
      area: "mcp",
      action: "check_all",
      directory: scratch.project,
    });
    expect(reply).toMatchObject({
      outcome: "started",
      operation: { title: "Checking 2 servers", progress: { done: 0, total: 2 } },
    });
    afterReply?.();
    if (reply.outcome !== "started") return;
    expect(await port.finished(reply.operation.id)).toMatchObject({
      status: "succeeded",
      message: "1 connected, 0 need sign-in, 1 failed.",
    });
    expect((await row("broken")).state.tone).toBe("error");
  });

  test("check all checks every server at once and records each as it lands", async () => {
    const SLOW_MS = 1500;
    writeJson(localFile(), {
      mcpServers: {
        slowA: scratch.markerServer({ args: [MARKER_SERVER, scratch.marker, `slow-${SLOW_MS}`] }),
        slowB: scratch.markerServer({ args: [MARKER_SERVER, scratch.marker, `slow-${SLOW_MS}`] }),
        fast: scratch.markerServer(),
      },
    });
    const ids = Object.fromEntries(
      await Promise.all(
        ["slowA", "slowB", "fast"].map(async (name) => [name, (await row(name)).id]),
      ),
    );
    const startedAt = performance.now();
    const { reply, afterReply } = await connection.action({
      area: "mcp",
      action: "check_all",
      directory: scratch.project,
    });
    if (reply.outcome !== "started") throw new Error("Expected a started check");
    expect(reply.operation.rowIds?.toSorted()).toEqual(Object.values(ids).map(String).toSorted());
    afterReply?.();

    // The fast server's row reads as checked while both slow ones are still connecting.
    let fastLandedFirst = false;
    const finalOf = () =>
      port.operations.findLast((op) => op.id === reply.operation.id && op.status !== "running");
    while (finalOf() === undefined) {
      const states = Object.fromEntries(
        await Promise.all(
          ["slowA", "slowB", "fast"].map(async (name) => [name, (await row(name)).state.label]),
        ),
      );
      if (states.fast === "Connected" && states.slowA === "Connecting…") fastLandedFirst = true;
      if (fastLandedFirst) break;
      await Bun.sleep(20);
    }
    expect(fastLandedFirst).toBe(true);
    expect(port.changes.length).toBeGreaterThan(0);

    expect(await port.finished(reply.operation.id)).toMatchObject({
      status: "succeeded",
      message: "3 connected, 0 need sign-in, 0 failed.",
    });
    // Two slow servers take about as long as one, not as long as both.
    expect(performance.now() - startedAt).toBeLessThan(SLOW_MS * 2);
  });

  test("reset approvals asks as a danger and reports what other settings still decide", async () => {
    writeJson(join(scratch.project, ".mcp.json"), { mcpServers: { repo: { command: "fixture" } } });
    writeJson(localFile(), { enabledMcpjsonServers: ["repo"], theme: "dark" });
    const request = { area: "mcp", action: "reset_approvals", directory: scratch.project };
    const asked = (await connection.action(request)).reply;
    if (asked.outcome !== "confirm") throw new Error("Expected a confirmation");
    expect(asked.confirmation).toMatchObject({ title: "Reset approvals?", danger: true });
    const done = await connection.action({ ...request, confirm: asked.confirmation.token });
    expect(done.reply).toEqual({
      outcome: "done",
      message:
        "Project-scoped (.mcp.json) server approvals and rejections stored for this project have been reset. You will be prompted for approval next time you start otherside.",
      reload: true,
    });
    expect(readLocal()).toEqual({ theme: "dark" });
  });
});

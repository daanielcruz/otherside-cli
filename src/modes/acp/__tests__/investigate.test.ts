import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { READ_ONLY_NOTICE } from "@/engine/tools/investigation/index.ts";
import { READING_BUDGET_USED } from "@/engine/transport/tool-loop.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

const INVESTIGATION_TOOLS = ["ReadFile", "ListFiles", "SearchFiles", "GitHistory"];

function git(cwd: string, args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Example Author",
      GIT_AUTHOR_EMAIL: "author@example.invalid",
      GIT_COMMITTER_NAME: "Example Author",
      GIT_COMMITTER_EMAIL: "author@example.invalid",
    },
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

/** A checkout on `feature` whose one commit changes a line of notes.txt since `base`. */
function checkout(peer: ProtocolPeer): string {
  const directory = join(peer.root, "checkout");
  mkdirSync(directory);
  git(directory, ["init", "-q", "-b", "base"]);
  writeFileSync(join(directory, "notes.txt"), "first\nsecond\n");
  git(directory, ["add", "."]);
  git(directory, ["commit", "-q", "-m", "start"]);
  git(directory, ["checkout", "-q", "-b", "feature"]);
  writeFileSync(join(directory, "notes.txt"), "first\nchanged\n");
  git(directory, ["commit", "-q", "-am", "change the second line"]);
  writeFileSync(join(peer.root, "outside.txt"), "outside the checkout\n");
  return directory;
}

/** A directory whose one file matches a search on six hundred wide lines. */
function wideCheckout(peer: ProtocolPeer): string {
  const directory = join(peer.root, "wide");
  mkdirSync(directory);
  writeFileSync(join(directory, "wide.txt"), `needle ${"x".repeat(495)}\n`.repeat(600));
  return directory;
}

/** A repository whose Git child blocks reading its packed refs until it is killed. */
function stuckCheckout(peer: ProtocolPeer): string {
  const directory = join(peer.root, "stuck");
  mkdirSync(directory);
  git(directory, ["init", "-q"]);
  rmSync(join(directory, ".git/packed-refs"), { force: true });
  Bun.spawnSync(["mkfifo", join(directory, ".git/packed-refs")]);
  return directory;
}

function tree(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((path) => path !== join("config", "device-id"))
    .sort();
}

function answer(result: Frame): Record<string, { content: string; isError: boolean }> {
  if (typeof result.text !== "string") throw new Error("Missing investigation text");
  const parsed: unknown = JSON.parse(result.text);
  if (!isRecord(parsed)) throw new Error("Unexpected investigation text");
  const results: Record<string, { content: string; isError: boolean }> = {};
  for (const [id, value] of Object.entries(parsed)) {
    if (!isRecord(value) || typeof value.content !== "string") throw new Error(id);
    results[id] = { content: value.content, isError: value.isError === true };
  }
  return results;
}

// Provider requests reach the test over IPC, which can trail the reply frame.
async function providerRequests(peer: ProtocolPeer, expected: number): Promise<Frame[]> {
  for (let attempt = 0; attempt < 100 && peer.providerRequests.length < expected; attempt++)
    await Bun.sleep(20);
  return peer.providerRequests;
}

async function waitForProcess(token: string): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const listed = Bun.spawnSync(["ps", "-axo", "pid=,command="]).stdout.toString();
    const line = listed
      .split("\n")
      .find((entry) => entry.includes(token) && !entry.includes("ps -axo"));
    if (line) return Number.parseInt(line.trim(), 10);
    await Bun.sleep(20);
  }
  throw new Error("The Git child never started");
}

async function waitForExit(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await Bun.sleep(20);
  }
  return false;
}

describe.skipIf(process.platform === "win32")("ACP read-only investigation", () => {
  test.each([1, 2])("advertises the extension on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    const initialized = await peer.initialize(version);
    const capabilities = version === 1 ? initialized.agentCapabilities : initialized.capabilities;
    expect(isRecord(capabilities) && capabilities._meta).toMatchObject({
      "otherside/investigate": true,
    });
  });

  test.each([
    1, 2,
  ])("reads over several tool turns and leaves no trace on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    const directory = checkout(peer);
    await peer.initialize(version);
    const before = tree(peer.root);
    const result = await peer.result("_otherside/investigate", {
      prompt: "investigate-read",
      system: "Answer with JSON.",
      cwd: directory,
      timeoutMs: 20_000,
    });
    expect(result.model).toBe("xai/grok-composer-2.5-fast");
    const results = answer(result);
    expect(results.list).toEqual({ content: "notes.txt", isError: false });
    expect(results.stat?.content).toContain("notes.txt | 2 +-");
    expect(results.log?.content).toMatch(/Example Author\tchange the second line$/);
    expect(results.read).toEqual({ content: "1\tfirst\n2\tchanged", isError: false });
    expect(results.search?.content).toBe("notes.txt:2:changed");
    expect(result.text).not.toContain(READING_BUDGET_USED);
    expect(await providerRequests(peer, 3)).toHaveLength(3);
    for (const request of peer.providerRequests) {
      expect(request.harness).toBeNull();
      expect(
        Array.isArray(request.tools) &&
          request.tools.map((tool) => (isRecord(tool) ? tool.name : null)),
      ).toEqual(INVESTIGATION_TOOLS);
      expect(Array.isArray(request.messages) && request.messages.slice(0, 2)).toMatchObject([
        {
          role: "system",
          content: [{ type: "text", text: `Answer with JSON.\n\n${READ_ONLY_NOTICE}` }],
        },
        { role: "user", content: [{ type: "text", text: "investigate-read" }] },
      ]);
    }
    expect(await peer.result("session/list")).toEqual({ sessions: [] });
    expect(existsSync(join(peer.root, "sessions"))).toBe(false);
    expect(tree(peer.root)).toEqual(before);
    expect(peer.updates()).toEqual([]);
  });

  test("places one cache breakpoint at the end of each request on the Anthropic route", async () => {
    const peer = new ProtocolPeer();
    const directory = checkout(peer);
    await peer.initialize();
    await peer.result("_otherside/investigate", {
      prompt: "investigate-read",
      model: "anthropic/acp-test-model",
      cwd: directory,
      timeoutMs: 20_000,
    });
    const requests = await providerRequests(peer, 3);
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      const body = request.body;
      if (!isRecord(body) || !Array.isArray(body.messages)) throw new Error("Missing body");
      const marked = body.messages.flatMap((message: unknown, at) => {
        const content = isRecord(message) && Array.isArray(message.content) ? message.content : [];
        return content.flatMap((block: unknown, index) =>
          isRecord(block) && block.cache_control !== undefined
            ? [{ at, index, last: index === content.length - 1, block }]
            : [],
        );
      });
      expect(marked).toEqual([
        {
          at: body.messages.length - 1,
          index: expect.any(Number),
          last: true,
          block: expect.objectContaining({ cache_control: { type: "ephemeral" } }),
        },
      ]);
    }
  });

  test("turns down tools outside the closed set without consulting modes, rules or hooks", async () => {
    const peer = new ProtocolPeer();
    const marker = join(peer.root, "hook-ran");
    const hook = {
      command: `${JSON.stringify(process.execPath)} --eval ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`)}`,
    };
    peer.configure({
      defaultMode: "yolo",
      permissions: { allow: ["Bash", "Write", "Read", "Bash(*)"] },
      hooks: { preToolUse: [hook], postToolUse: [hook], sessionStart: [hook] },
    });
    const directory = checkout(peer);
    await peer.initialize();
    const results = answer(
      await peer.result("_otherside/investigate", {
        prompt: "investigate-refused",
        cwd: directory,
        timeoutMs: 20_000,
      }),
    );
    expect(results.shell).toEqual({
      content: `There is no Bash tool. The tools are ${INVESTIGATION_TOOLS.join(", ")}.`,
      isError: true,
    });
    expect(results.write?.isError).toBe(true);
    expect(results.escape).toEqual({
      content: "../outside.txt is outside the investigated directory.",
      isError: true,
    });
    expect(results.malformed?.content).toStartWith("Invalid GitHistory input");
    expect(existsSync(join(directory, "escaped"))).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  test("ends at the time limit with its own error", async () => {
    const peer = new ProtocolPeer();
    const directory = checkout(peer);
    await peer.initialize();
    const frame = await peer.request("_otherside/investigate", {
      prompt: "hold",
      cwd: directory,
      timeoutMs: 200,
    });
    expect(frame.error).toEqual({
      code: -32001,
      message: "The investigation reached its 200 ms time limit.",
      data: { reason: "timeLimit" },
    });
  });

  test("reports the tool turn cap with its own error", async () => {
    const peer = new ProtocolPeer();
    const directory = checkout(peer);
    await peer.initialize();
    const frame = await peer.request("_otherside/investigate", {
      prompt: "investigate-forever",
      cwd: directory,
      timeoutMs: 20_000,
      maxToolTurns: 2,
    });
    expect(frame.error).toEqual({
      code: -32002,
      message: "The investigation used its 2 tool turns without answering.",
      data: { reason: "turnLimit" },
    });
    expect(await providerRequests(peer, 3)).toHaveLength(3);
  });

  test("answers from what it read once the reading budget is used", async () => {
    const peer = new ProtocolPeer();
    const directory = wideCheckout(peer);
    await peer.initialize();
    const results = answer(
      await peer.result("_otherside/investigate", {
        prompt: "investigate-budget",
        model: "xai/acp-test-model",
        cwd: directory,
        timeoutMs: 20_000,
      }),
    );
    expect(results.first?.content).toStartWith("wide.txt:1:needle");
    expect(results.second).toEqual({ content: READING_BUDGET_USED, isError: true });
    expect(await providerRequests(peer, 3)).toHaveLength(3);
  });

  test("ends with its own error when the model keeps reading past the budget", async () => {
    const peer = new ProtocolPeer();
    const directory = wideCheckout(peer);
    await peer.initialize();
    const frame = await peer.request("_otherside/investigate", {
      prompt: "investigate-greedy",
      model: "xai/acp-test-model",
      cwd: directory,
      timeoutMs: 20_000,
    });
    expect(frame.error).toEqual({
      code: -32003,
      message: "The investigation filled the model's context without answering.",
      data: { reason: "contextLimit" },
    });
    expect(await providerRequests(peer, 3)).toHaveLength(3);
  });

  test.each([
    "cancel",
    "disconnect",
  ])("kills the Git child when the client chooses to %s mid-tool", async (ending) => {
    const peer = new ProtocolPeer();
    const directory = stuckCheckout(peer);
    await peer.initialize();
    const token = `waiting-${crypto.randomUUID().slice(0, 8)}`;
    peer.send({
      id: "stuck",
      method: "_otherside/investigate",
      params: { prompt: `investigate-stuck ${token}`, cwd: directory, timeoutMs: 20_000 },
    });
    const pid = await waitForProcess(token);
    if (ending === "cancel") {
      peer.notify("$/cancel_request", { requestId: "stuck" });
      const frame = await peer.wait((candidate) => candidate.id === "stuck");
      expect(frame.error).toEqual({ code: -32800, message: "Request cancelled." });
    } else {
      peer.child.stdin.end();
      await peer.child.exited;
    }
    expect(await waitForExit(pid)).toBe(true);
  });

  test("withholds a refusal behind the generic failure", async () => {
    const peer = new ProtocolPeer();
    const directory = checkout(peer);
    await peer.initialize();
    const frame = await peer.request("_otherside/investigate", {
      prompt: "refuse",
      model: "anthropic/acp-test-model",
      cwd: directory,
      timeoutMs: 20_000,
    });
    expect(frame.error).toEqual({ code: -32603, message: "The request failed." });
    expect(JSON.stringify(peer.frames)).not.toContain("declined by the provider");
  });

  test.each([
    { name: "a missing directory", params: { prompt: "hello", timeoutMs: 1000 } },
    { name: "a relative directory", params: { prompt: "hello", cwd: "checkout", timeoutMs: 1000 } },
    { name: "a missing time limit", params: { prompt: "hello", cwd: "/" } },
    { name: "a zero time limit", params: { prompt: "hello", cwd: "/", timeoutMs: 0 } },
    {
      name: "a zero turn cap",
      params: { prompt: "hello", cwd: "/", timeoutMs: 1000, maxToolTurns: 0 },
    },
    {
      name: "a signed-out route",
      params: { prompt: "hello", cwd: "/", timeoutMs: 1000, model: "codex/acp-test-model" },
    },
    { name: "a file for a directory", params: { prompt: "hello", cwd: "FILE", timeoutMs: 1000 } },
  ])("rejects $name without calling a provider", async ({ params }) => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const file = join(peer.root, "outside.txt");
    writeFileSync(file, "");
    const frame = await peer.request("_otherside/investigate", {
      ...params,
      ...(params.cwd === "FILE" ? { cwd: file } : {}),
    });
    expect(frame.error).toMatchObject({ code: -32602 });
    expect(peer.providerRequests).toEqual([]);
  });
});

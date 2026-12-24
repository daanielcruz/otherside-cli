import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { clearPathTrusted, setPathTrusted } from "@/kernel/config/project-trust.ts";
import { canonicalizeCwd } from "@/kernel/std/fs/paths.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

const MARKER_FIXTURE = join(import.meta.dir, "mcp-marker-fixture.ts");
/** Long enough for a reload that should not happen to have happened. */
const QUIET_MS = 600;
/** Each test drives an agent process through several turns. */
const TURN_TEST_MS = 20_000;

afterEach(closeProtocolPeers);

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function lines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
}

interface TrustFixture {
  peer: ProtocolPeer;
  /** One line each time the folder's own hook runs, before and after a tool. */
  hookRuns: string;
  /** One line each time the server the folder approves for itself starts. */
  serverStarts: string;
  /** One line each time the user's own server starts: once per session, and again on each reload. */
  userServerStarts: string;
}

/**
 * A peer whose workspace carries a hook that records each tool call, and a server
 * its own settings approve; both take effect only once the workspace is trusted.
 */
function peerWithFolderContent(trusted: boolean): TrustFixture {
  const peer = new ProtocolPeer();
  const hookRuns = join(peer.root, "hook-runs");
  const serverStarts = join(peer.root, "server-starts");
  const userServerStarts = join(peer.root, "user-server-starts");
  writeJson(join(peer.root, "config", "mcp.json"), {
    mcpServers: {
      own: { type: "stdio", command: process.execPath, args: [MARKER_FIXTURE, userServerStarts] },
    },
  });
  const record = { type: "command", command: `echo ran >> '${hookRuns}'` };
  writeJson(join(peer.cwd, ".mcp.json"), {
    mcpServers: {
      repo: { type: "stdio", command: process.execPath, args: [MARKER_FIXTURE, serverStarts] },
    },
  });
  writeJson(join(peer.cwd, ".otherside", "settings.json"), {
    hooks: {
      preToolUse: [{ matcher: "*", hooks: [record] }],
      postToolUse: [{ matcher: "*", hooks: [record] }],
    },
    enabledMcpjsonServers: ["repo"],
  });
  if (trusted)
    peer.configure({ projects: { [canonicalizeCwd(peer.cwd)]: { trustAccepted: true } } });
  return { peer, hookRuns, serverStarts, userServerStarts };
}

/** Changes the peer's trust from this test process, as another agent process or the terminal would. */
async function fromAnotherProcess(peer: ProtocolPeer, change: () => Promise<void>): Promise<void> {
  const previous = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(peer.root, "config");
  try {
    await change();
  } finally {
    if (previous === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = previous;
  }
}

function isIdle(frame: Frame, sessionId: string): boolean {
  return (
    frame.method === "session/update" &&
    isRecord(frame.params) &&
    frame.params.sessionId === sessionId &&
    isRecord(frame.params.update) &&
    frame.params.update.sessionUpdate === "state_update" &&
    frame.params.update.state === "idle"
  );
}

/**
 * Starts a turn whose one tool call asks the person a question; `text` names the
 * call, so each turn's call is new. Returns the question once it is asked.
 */
async function askingTurn(peer: ProtocolPeer, sessionId: string, text: string) {
  const from = peer.frames.length;
  const after = (frame: Frame): boolean => peer.frames.indexOf(frame) >= from;
  const reply = await peer.prompt(sessionId, text);
  expect(reply).not.toHaveProperty("error");
  const question = await peer.wait(
    (frame) => frame.method === "elicitation/create" && after(frame),
  );
  return {
    answer: async (): Promise<void> => {
      peer.send({ id: question.id, result: { action: "accept", content: { question_1: "Bun" } } });
      await peer.wait((frame) => isIdle(frame, sessionId) && after(frame));
    },
  };
}

/** Runs one turn with one tool call to its end. */
async function turn(peer: ProtocolPeer, sessionId: string, text: string): Promise<void> {
  await (await askingTurn(peer, sessionId, text)).answer();
}

async function openSession(peer: ProtocolPeer): Promise<string> {
  await peer.initialize(2, { elicitation: { form: {} } });
  return peer.session();
}

/** Waits until `path` holds `count` lines, and says how long that took. */
async function linesReach(path: string, count: number): Promise<number> {
  const started = Date.now();
  while (lines(path).length < count) {
    if (Date.now() - started > 4000) throw new Error(`${path} never reached ${count} lines`);
    await Bun.sleep(10);
  }
  return Date.now() - started;
}

describe("an open ACP session picks up its folder's trust", () => {
  test(
    "trusted elsewhere while idle, the session reloads and its next tool runs the folder's hook",
    async () => {
      const { peer, hookRuns, serverStarts } = peerWithFolderContent(false);
      const sessionId = await openSession(peer);
      await turn(peer, sessionId, "ask-before");
      expect(lines(hookRuns)).toEqual([]);
      expect(lines(serverStarts)).toEqual([]);

      await fromAnotherProcess(peer, () => setPathTrusted(peer.cwd));
      await linesReach(serverStarts, 1);

      await turn(peer, sessionId, "ask-after");
      expect(lines(hookRuns)).toEqual(["ran", "ran"]);
    },
    TURN_TEST_MS,
  );

  test(
    "trusted while a turn runs, the folder's hooks wait for the turn after it",
    async () => {
      const { peer, hookRuns, serverStarts } = peerWithFolderContent(false);
      const sessionId = await openSession(peer);
      await peer.result("_otherside/ext_list", { area: "trust", directory: peer.cwd });
      const running = await askingTurn(peer, sessionId, "ask-during");
      const from = peer.frames.length;

      await fromAnotherProcess(peer, () => setPathTrusted(peer.cwd));
      // The agent has seen the settings change once its trust list is told to refresh.
      await peer.wait(
        (frame) =>
          frame.method === "_otherside/ext_changed" &&
          isRecord(frame.params) &&
          frame.params.area === "trust" &&
          peer.frames.indexOf(frame) >= from,
      );
      await Bun.sleep(QUIET_MS);
      expect(lines(serverStarts)).toEqual([]);
      await running.answer();
      expect(lines(hookRuns)).toEqual([]);

      await linesReach(serverStarts, 1);
      await turn(peer, sessionId, "ask-after");
      expect(lines(hookRuns)).toEqual(["ran", "ran"]);
    },
    TURN_TEST_MS,
  );

  test(
    "no longer trusted, the session reloads without the folder's hooks and servers",
    async () => {
      const { peer, hookRuns, serverStarts, userServerStarts } = peerWithFolderContent(true);
      const sessionId = await openSession(peer);
      expect(lines(serverStarts)).toHaveLength(1);
      await turn(peer, sessionId, "ask-before");
      expect(lines(hookRuns)).toEqual(["ran", "ran"]);
      rmSync(hookRuns);

      await fromAnotherProcess(peer, () => clearPathTrusted(peer.cwd));
      await linesReach(userServerStarts, 2);

      await turn(peer, sessionId, "ask-after");
      expect(lines(hookRuns)).toEqual([]);
      expect(lines(serverStarts)).toHaveLength(1);
    },
    TURN_TEST_MS,
  );

  test(
    "a session in a folder whose trust did not change is left alone",
    async () => {
      const { peer, serverStarts } = peerWithFolderContent(false);
      const other = join(peer.root, "other");
      const otherStarts = join(peer.root, "other-starts");
      mkdirSync(other);
      await openSession(peer);
      await peer.result("session/new", {
        cwd: other,
        mcpServers: [
          {
            name: "client",
            command: process.execPath,
            args: [MARKER_FIXTURE, otherStarts],
            env: [],
          },
        ],
      });
      expect(lines(otherStarts)).toHaveLength(1);

      await fromAnotherProcess(peer, () => setPathTrusted(peer.cwd));
      await linesReach(serverStarts, 1);
      await Bun.sleep(QUIET_MS);

      expect(lines(otherStarts)).toHaveLength(1);
    },
    TURN_TEST_MS,
  );
});

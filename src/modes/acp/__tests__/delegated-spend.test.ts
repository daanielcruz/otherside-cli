import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

const HOUR_MS = 3_600_000;
const repo = resolve(import.meta.dir, "../../../..");
const WORKER_REQUEST = { input: 11, cacheRead: 0, cacheWrite: 0, output: 7, reasoning: 0 };

async function historyRows(peer: ProtocolPeer): Promise<Frame[]> {
  const now = Date.now();
  const history = await peer.result("_otherside/usage_history", {
    since: new Date(Math.floor(now / HOUR_MS) * HOUR_MS - HOUR_MS).toISOString(),
    until: new Date(Math.floor(now / HOUR_MS) * HOUR_MS + 2 * HOUR_MS).toISOString(),
  });
  if (!Array.isArray(history.rows)) throw new Error("Missing history rows");
  return history.rows.filter(isRecord);
}

function summedSpend(rows: Frame[]): { requests: number; tokens: typeof WORKER_REQUEST } {
  const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  let requests = 0;
  for (const row of rows) {
    requests += Number(row.requests);
    if (!isRecord(row.tokens)) continue;
    for (const key of Object.keys(tokens) as (keyof typeof tokens)[])
      tokens[key] += Number(row.tokens[key]);
  }
  return { requests, tokens };
}

describe("a delegated agent's spend reaches the usage history", () => {
  test("from an ACP session", async () => {
    const peer = new ProtocolPeer({}, { OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND: "1" });
    await peer.initialize(2);
    const sessionId = await peer.session();
    await peer.result("session/set_mode", { sessionId, modeId: "yolo" });

    const response = await peer.prompt(sessionId, "activity-agent");
    expect(response.error).toBeUndefined();
    await peer.idle(sessionId);

    const rows = await historyRows(peer);
    expect(rows.map((row) => row.sessionId)).toEqual([sessionId]);
    expect(rows[0]).toMatchObject({ provider: "xai", model: "acp-test-model" });
    expect(summedSpend(rows)).toEqual({ requests: 1, tokens: WORKER_REQUEST });
  });

  test("from a print run", async () => {
    const peer = new ProtocolPeer({ defaultMode: "yolo" });
    const run = Bun.spawn(
      [
        process.execPath,
        "--preload",
        join(import.meta.dir, "provider-fixture.ts"),
        join(repo, "src/main.ts"),
        "-p",
        "activity-agent",
      ],
      {
        cwd: peer.cwd,
        env: {
          PATH: process.env.PATH,
          TMPDIR: tmpdir(),
          HOME: peer.root,
          OTHERSIDE_CONFIG_DIR: join(peer.root, "config"),
          OTHERSIDE_EPHEMERAL_SESSIONS_DIR: join(peer.root, "sessions"),
          OTHERSIDE_DISABLE_CRON: "1",
          OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND: "1",
          NODE_ENV: "test",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exitCode, output] = await Promise.all([run.exited, new Response(run.stdout).text()]);
    expect({ exitCode, output: output.trim() }).toEqual({
      exitCode: 0,
      output: "Activity launched",
    });

    await peer.initialize(2);
    const rows = await historyRows(peer);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: "xai", model: "acp-test-model" });
    expect(summedSpend(rows)).toEqual({ requests: 1, tokens: WORKER_REQUEST });
  });
});

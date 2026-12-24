import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { closeProtocolPeers, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

const SESSION = "33333333-3333-4333-8333-333333333333";

function spendLine(uuid: string, timestamp: string, provider: string, model: string): string {
  return JSON.stringify({
    type: "assistant",
    uuid,
    parentUuid: null,
    timestamp,
    sessionId: SESSION,
    version: "1.3.0",
    message: {
      role: "assistant",
      model,
      content: [{ type: "text", text: "answer" }],
      usage: {
        input_tokens: 1_000_000,
        output_tokens: 10,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
    _os: { route: { provider, model }, provider, model, requestCount: 1 },
  });
}

function writeFixtureSession(peer: ProtocolPeer): void {
  const dir = join(peer.root, "config", "projects", "-placeholder-project");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${SESSION}.jsonl`),
    [
      spendLine("a", "2026-07-02T09:15:00.000Z", "anthropic", "claude-placeholder"),
      spendLine("b", "2026-07-02T10:15:00.000Z", "deepseek", "deepseek-chat"),
    ]
      .map((line) => `${line}\n`)
      .join(""),
  );
}

describe("usage history over ACP", () => {
  for (const version of [1, 2]) {
    test(`v${version} advertises the history and answers the hours a range covers`, async () => {
      const peer = new ProtocolPeer();
      writeFixtureSession(peer);
      const init = await peer.initialize(version);
      const capabilities = (version === 1 ? init.agentCapabilities : init.capabilities) as {
        _meta: Record<string, unknown>;
      };
      expect(capabilities._meta["otherside/usageHistory"]).toBe(true);

      const history = await peer.result("_otherside/usage_history", {
        since: "2026-07-02T10:00:00Z",
        until: "2026-07-02T12:00:00+01:00",
      });

      expect(history).toEqual({
        complete: true,
        rows: [
          {
            hourStart: "2026-07-02T10:00:00.000Z",
            provider: "deepseek",
            providerName: "DeepSeek",
            model: "deepseek-chat",
            sessionId: SESSION,
            requests: 1,
            tokens: { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 10, reasoning: 0 },
            costUsd: expect.closeTo(0.14 + 10 * 0.28e-6, 10),
          },
        ],
      });
      expect(existsSync(join(peer.root, "config", "usage", "history-cache.json"))).toBe(true);
    });
  }

  test("refuses a range that is not two ordered instants", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize(2);

    const unordered = await peer.request("_otherside/usage_history", {
      since: "2026-07-02T12:00:00Z",
      until: "2026-07-02T10:00:00Z",
    });
    const dayOnly = await peer.request("_otherside/usage_history", {
      since: "2026-07-02",
      until: "2026-07-03",
    });

    expect(unordered.error).toEqual(expect.objectContaining({ code: -32602 }));
    expect(dayOnly.error).toEqual(expect.objectContaining({ code: -32602 }));
  });
});

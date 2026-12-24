import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

/** What the local balance endpoint answers next, and how many reads reached it. */
let reply: (request: Request) => Response = () => new Response("unset", { status: 500 });
let served = 0;
const endpoint = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => {
    served += 1;
    return reply(request);
  },
});
const devtoolsDir = mkdtempSync(join(tmpdir(), "otherside-acp-balance-"));
const devtoolsConfig = join(devtoolsDir, "devtools.json");
writeFileSync(
  devtoolsConfig,
  JSON.stringify({ version: 1, providers: { deepseek: { balance: `${endpoint.url}balance` } } }),
);

afterAll(() => {
  endpoint.stop(true);
  removeScratch(devtoolsDir);
});

function balancePeer(environment: Record<string, string | undefined> = {}): ProtocolPeer {
  served = 0;
  return new ProtocolPeer(
    {},
    {
      OTHERSIDE_DEVTOOLS_CONFIG: devtoolsConfig,
      OTHERSIDE_DEEPSEEK_API_KEY: "deepseek-placeholder-key",
      // A refresh reads every signed-in provider; only the local endpoint may answer.
      HTTPS_PROXY: "http://127.0.0.1:9",
      HTTP_PROXY: "http://127.0.0.1:9",
      NO_PROXY: "127.0.0.1",
      ...environment,
    },
  );
}

async function deepseek(
  peer: ProtocolPeer,
  refresh: boolean,
  sessionId?: string,
): Promise<Frame | undefined> {
  return deepseekOf(
    await peer.result("_otherside/usage", {
      ...(refresh ? { refresh } : {}),
      ...(sessionId ? { sessionId } : {}),
    }),
  );
}

function deepseekOf(usage: unknown): Frame | undefined {
  if (!isRecord(usage) || !Array.isArray(usage.providers)) throw new Error("Missing providers");
  return usage.providers.filter(isRecord).find((provider) => provider.id === "deepseek");
}

function wallet(total: string): Response {
  return Response.json({
    is_available: true,
    balance_infos: [
      {
        currency: "CNY",
        total_balance: total,
        granted_balance: "0.00",
        topped_up_balance: total,
      },
    ],
  });
}

describe("DeepSeek balance over ACP", () => {
  for (const version of [1, 2]) {
    test(`v${version} advertises balances and carries the wallet once a refresh read it`, async () => {
      reply = () =>
        Response.json({
          is_available: true,
          balance_infos: [
            {
              currency: "CNY",
              total_balance: "12.34",
              granted_balance: "2.00",
              topped_up_balance: "10.34",
            },
          ],
        });
      const peer = balancePeer();
      const init = await peer.initialize(version);
      const capabilities = (version === 1 ? init.agentCapabilities : init.capabilities) as {
        _meta: Record<string, unknown>;
      };
      expect(capabilities._meta["otherside/usageBalances"]).toBe(true);

      const cached = await deepseek(peer, false);
      expect(cached).toBeDefined();
      expect(cached?.balance).toBeUndefined();
      expect(served).toBe(0);

      const balance = {
        entries: [
          {
            label: "Balance",
            amount: 12.34,
            currency: "CNY",
            detail: "Granted 2.00 · topped up 10.34",
          },
        ],
        usable: true,
        readAt: expect.any(String),
      };
      expect((await deepseek(peer, true))?.balance).toEqual(balance);
      expect((await deepseek(peer, false))?.balance).toEqual(balance);
      expect((await deepseek(peer, true))?.balance).toEqual(balance);
      expect(served).toBe(1);
    });
  }

  test("announces a balance it read as a usage change", async () => {
    reply = () =>
      Response.json({
        is_available: true,
        balance_infos: [
          {
            currency: "CNY",
            total_balance: "12.34",
            granted_balance: "2.00",
            topped_up_balance: "10.34",
          },
        ],
      });
    const peer = balancePeer();
    await peer.initialize(2);
    await deepseek(peer, true);
    const changed = await peer.wait((frame) => frame.method === "_otherside/usage_changed");
    const providers = isRecord(changed.params) ? changed.params.providers : undefined;
    expect(
      Array.isArray(providers) &&
        providers.filter(isRecord).find((provider) => provider.id === "deepseek")?.balance,
    ).toMatchObject({ entries: [{ amount: 12.34, currency: "CNY" }] });
  });

  test("reports a refused read in words and carries no balance", async () => {
    reply = () => new Response("denied", { status: 401 });
    const peer = balancePeer();
    await peer.initialize(2);

    const refreshed = await deepseek(peer, true);

    expect(refreshed?.balance).toBeUndefined();
    expect(refreshed?.usageError).toBe("DeepSeek key cannot read balance. Check key permissions.");
  });

  test("answers a session on an extra sign-in as that account and keeps the standard one apart", async () => {
    const keys: (string | null)[] = [];
    reply = (request) => {
      const key = request.headers.get("authorization");
      keys.push(key);
      return wallet(key === "Bearer extra-key" ? "5.00" : "9.00");
    };
    const peer = balancePeer({ OTHERSIDE_DEEPSEEK_API_KEY: undefined });
    writeFileSync(
      join(peer.root, "config/credentials.json"),
      JSON.stringify({
        deepseek: { apiKey: "standard-key" },
        extraSignIns: {
          deepseek: {
            next: 2,
            entries: {
              x1: {
                kind: "api_key",
                addedAt: "2026-12-22T00:00:00.000Z",
                install: {},
                credential: { apiKey: "extra-key" },
              },
            },
          },
        },
      }),
      { mode: 0o600 },
    );
    await peer.initialize(2);
    const { sessionId } = await peer.result("session/new", {
      cwd: peer.cwd,
      mcpServers: [],
      _meta: { "otherside/model": "deepseek/deepseek-flash", "otherside/signIn": "x1" },
    });

    const extra = await deepseek(peer, true, String(sessionId));
    expect(extra?.balance).toMatchObject({ entries: [{ amount: 5 }] });
    expect(keys).toEqual(["Bearer extra-key"]);
    expect((await deepseek(peer, false))?.balance).toBeUndefined();

    expect((await deepseek(peer, true))?.balance).toMatchObject({ entries: [{ amount: 9 }] });
    const again = await deepseek(peer, false, String(sessionId));
    expect(again?.balance).toMatchObject({ entries: [{ amount: 5 }] });

    const unknown = await peer.request("_otherside/usage", { sessionId: "not-open" });
    expect(unknown.error).toBeDefined();
  });
});

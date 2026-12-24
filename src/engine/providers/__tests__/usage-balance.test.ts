import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { API_BALANCE_URL } from "@/engine/providers/deepseek/usage.ts";
import {
  resetQuotaRefreshMetaForTests,
  setQuotaRefreshNowForTests,
} from "@/engine/providers/quota-refresh.ts";
import { antigravityBalance, codexBalance } from "@/engine/providers/usage-balance.ts";
import { accountUsage, loadProviderUsage } from "@/engine/session/usage/account.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

registerAllProviders();

/** What the local balance endpoint answers next. */
let reply: () => Response = () => new Response("unset", { status: 500 });
let served = 0;
const endpoint = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => {
    served += 1;
    return reply();
  },
});

const originalFetch = globalThis.fetch;
const savedKey = process.env.OTHERSIDE_DEEPSEEK_API_KEY;
const savedConfig = process.env.OTHERSIDE_CONFIG_DIR;
let configDir = "";

beforeAll(() => {
  globalThis.fetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== API_BALANCE_URL) throw new Error(`Network is restricted to the fixture: ${url}`);
      return originalFetch(endpoint.url, init);
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  endpoint.stop(true);
});

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "otherside-usage-balance-"));
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  process.env.OTHERSIDE_DEEPSEEK_API_KEY = "deepseek-placeholder-key";
  resetQuotaRefreshMetaForTests();
  served = 0;
});

afterEach(() => {
  resetQuotaRefreshMetaForTests();
  if (savedKey === undefined) delete process.env.OTHERSIDE_DEEPSEEK_API_KEY;
  else process.env.OTHERSIDE_DEEPSEEK_API_KEY = savedKey;
  if (savedConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfig;
  removeScratch(configDir);
});

function wallet(isAvailable: boolean, rows: unknown[]): Response {
  return Response.json({ is_available: isAvailable, balance_infos: rows });
}

const CNY = {
  currency: "CNY",
  total_balance: "12.34",
  granted_balance: "2.00",
  topped_up_balance: "10.34",
};

async function deepseekAccount() {
  await loadProviderUsage("deepseek");
  const usage = await accountUsage();
  return usage.providers.find((provider) => provider.id === "deepseek");
}

describe("DeepSeek balance in the account usage reply", () => {
  it("carries the total with granted and topped-up as detail", async () => {
    reply = () => wallet(true, [CNY]);

    expect(await deepseekAccount()).toMatchObject({
      balance: {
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
      },
    });
  });

  it("gives one entry per currency and says when the account cannot be used", async () => {
    reply = () =>
      wallet(false, [
        CNY,
        { currency: "USD", total_balance: "0.50", granted_balance: "0", topped_up_balance: "0.5" },
      ]);

    const account = await deepseekAccount();

    expect(account?.balance?.usable).toBe(false);
    expect(account?.balance?.entries.map(({ amount, currency }) => [amount, currency])).toEqual([
      [12.34, "CNY"],
      [0.5, "USD"],
    ]);
  });

  it("drops a malformed row instead of showing it as zero", async () => {
    reply = () =>
      wallet(true, [{ currency: "USD", total_balance: "not a number", granted_balance: "0" }, CNY]);

    expect((await deepseekAccount())?.balance?.entries).toEqual([
      expect.objectContaining({ amount: 12.34, currency: "CNY" }),
    ]);
  });

  it("reports a failed read in words and no balance", async () => {
    reply = () => new Response("denied", { status: 401 });

    const account = await deepseekAccount();

    expect(account?.balance).toBeUndefined();
    expect(account?.usageError).toBe("DeepSeek key cannot read balance. Check key permissions.");
  });

  it("reuses a read for 30 seconds", async () => {
    reply = () => wallet(true, [CNY]);
    await deepseekAccount();
    reply = () => wallet(true, [{ ...CNY, total_balance: "1.00" }]);

    const again = await deepseekAccount();

    expect(served).toBe(1);
    expect(again?.balance?.entries[0]?.amount).toBe(12.34);
  });

  it("keeps the last balance through a later failure and says the read failed", async () => {
    let now = 1_000_000;
    setQuotaRefreshNowForTests(() => now);
    reply = () => wallet(true, [CNY]);
    await deepseekAccount();
    now += 31_000;
    reply = () => new Response("unavailable", { status: 503 });

    const later = await deepseekAccount();

    expect(served).toBe(2);
    expect(later?.balance?.entries[0]?.amount).toBe(12.34);
    expect(later?.usageError).toBe("Unable to fetch DeepSeek balance: HTTP 503: unavailable");
  });
});

describe("credit balances of other providers", () => {
  it("carries a numeric Codex credit balance and nothing for unlimited or unknown credits", () => {
    const credits = (balance: string | null, unlimited = false) => ({
      credits: { hasCredits: true, unlimited, balance },
    });
    expect(codexBalance(credits("120.5"))).toEqual({
      entries: [{ label: "Credits", amount: 120.5, currency: "credits" }],
      usable: null,
    });
    expect(codexBalance(credits(null, true))).toBeNull();
    expect(codexBalance(credits("unknown"))).toBeNull();
    expect(codexBalance({})).toBeNull();
  });

  it("carries Google One AI credits only when the reply named them, a known zero included", () => {
    expect(antigravityBalance({ groups: [], creditBalance: 0 })?.entries).toEqual([
      { label: "Google One AI credits", amount: 0, currency: "credits" },
    ]);
    expect(antigravityBalance({ groups: [], creditBalance: null })).toBeNull();
  });
});

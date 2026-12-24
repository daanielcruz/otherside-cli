import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrapLlmApiRegistry } from "@/engine/providers/bootstrap.ts";
import { openCodeGoExtraSignIns } from "@/engine/providers/opencode-go/extra-sign-ins.ts";
import {
  applyOpenCodeGoQuotaWarning,
  fetchOpenCodeGoUsage,
  parseOpenCodeGoUsagePayload,
} from "@/engine/providers/opencode-go/usage.ts";
import {
  clearProviderQuotaObservations,
  warningForProvider,
} from "@/engine/session/usage/limits.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { loadAll, saveFor } from "@/kernel/storage/credentials.ts";
import { readExtraSignIn } from "@/kernel/storage/extra-sign-ins.ts";

let tempDir: string;
let prevConfigDir: string | undefined;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  bootstrapLlmApiRegistry();
  tempDir = mkdtempSync(join(tmpdir(), "opencode-go-usage-test-"));
  prevConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = tempDir;
  clearProviderQuotaObservations("opencode-go");
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  mock.restore();
  clearProviderQuotaObservations("opencode-go");
  if (prevConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = prevConfigDir;
  removeScratch(tempDir);
});

describe("parseOpenCodeGoUsagePayload", () => {
  it("parses rolling, weekly, and monthly windows including rate-limited status", () => {
    const parsed = parseOpenCodeGoUsagePayload({
      usage: {
        rolling: { status: "ok", percent: 30, resetsAt: "2026-12-19T15:00:00.000Z" },
        weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-12-23T00:00:00.000Z" },
        monthly: { status: "ok", percent: 50, resetsAt: "2027-01-19T00:00:00.000Z" },
      },
    });

    expect(parsed).toEqual({
      level: "OpenCode Go",
      windows: [
        {
          label: "5-hour rolling",
          limit: { utilization: 30, resetsAt: "2026-12-19T15:00:00.000Z" },
        },
        {
          label: "Weekly",
          limit: { utilization: 100, resetsAt: "2026-12-23T00:00:00.000Z" },
          detail: "Rate limited",
        },
        {
          label: "Monthly",
          limit: { utilization: 50, resetsAt: "2027-01-19T00:00:00.000Z" },
        },
      ],
    });
  });

  it("returns null on malformed or empty usage payloads", () => {
    expect(parseOpenCodeGoUsagePayload(null)).toBeNull();
    expect(parseOpenCodeGoUsagePayload({ usage: {} })).toBeNull();
  });
});

describe("fetchOpenCodeGoUsage", () => {
  it("fetches usage with the stored credential and applies quota warnings", async () => {
    await saveFor("opencode-go", { apiKey: "oc_sk_usage_fixture" });

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      expect(url).toContain("/inference/go/v1/usage");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer oc_sk_usage_fixture");
      return new Response(
        JSON.stringify({
          usage: {
            rolling: { status: "ok", percent: 35, resetsAt: "2029-12-19T15:00:00.000Z" },
            weekly: { status: "rate-limited", percent: 100, resetsAt: "2029-12-23T00:00:00.000Z" },
            monthly: { status: "ok", percent: 42, resetsAt: "2030-01-19T00:00:00.000Z" },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const data = await fetchOpenCodeGoUsage();
    expect(data?.windows).toHaveLength(3);

    applyOpenCodeGoQuotaWarning(data);
    expect(warningForProvider("opencode-go")?.message).toContain("OpenCode Go");
  });

  it("reads usage for an extra sign-in using its own credential", async () => {
    const seenAuth: string[] = [];
    globalThis.fetch = mock(async (_input: string | URL | Request, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      seenAuth.push(auth);
      return new Response(
        JSON.stringify({
          usage: {
            rolling: { status: "ok", percent: 12, resetsAt: "2029-12-19T15:00:00.000Z" },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    await saveFor("opencode-go", { apiKey: "oc_sk_std_1111" });
    const support = openCodeGoExtraSignIns();
    const flow = support.open({ kind: "add", label: "Extra Go" });
    await flow.forms[0]?.save?.({ apiKey: "oc_sk_extra_9999" });
    const storedMeta = flow.stored();
    expect(storedMeta).not.toBeNull();
    const entry = readExtraSignIn(await loadAll(), "opencode-go", storedMeta!.id);
    expect(entry).not.toBeNull();

    seenAuth.length = 0;
    const extraUsage = await fetchOpenCodeGoUsage({ kind: "extra", entry: entry! });
    expect(seenAuth).toEqual(["Bearer oc_sk_extra_9999"]);
    expect(extraUsage?.windows[0]?.limit.utilization).toBe(12);
  });
});

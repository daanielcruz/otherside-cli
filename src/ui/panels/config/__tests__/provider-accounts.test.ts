import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { markExtraSignInExpired } from "@/engine/accounts/extra-sign-in-support.ts";
import { windowPreferences } from "@/engine/computer-use/routes.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { type CredentialsBundle, loadAll, saveFor } from "@/kernel/storage/credentials.ts";
import { addExtraSignIn } from "@/kernel/storage/extra-sign-ins.ts";
import type { BrokerState } from "@/store/app-store/broker.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { providerSignInName } from "@/ui/chrome/sign-in-name.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { detailsRows } from "../rows.ts";
import { createConfigPanel } from "../string-view.ts";
import { stepWindowRole, windowRows } from "../window-roles.ts";

registerAllProviders();

const STATE: BrokerState = {
  provider: "anthropic",
  model: "claude-sonnet-4-5",
  effort: null,
  fastMode: false,
  permissionMode: "default",
  multiProvider: false,
};

let env: IsolatedTestEnv | undefined;
let panel: StringViewPanel | undefined;

function extraApiKeyEntry(apiKey: string, label?: string) {
  return () => ({
    kind: "api_key",
    ...(label !== undefined ? { label } : {}),
    addedAt: "2026-11-12T00:00:00.000Z",
    install: { deviceId: "d".repeat(64) },
    credential: { apiKey },
  });
}

async function mountConfigPanel(terminalRows: number, waitRenders = 2): Promise<StringViewPanel> {
  panel = createConfigPanel(() => {}, { initialTab: "details" });
  let renders = 0;
  await new Promise<void>((resolve) => {
    panel?.mount?.({
      requestRender: () => {
        renders += 1;
        if (renders === waitRenders) resolve();
      },
      pushFocus: () => {},
      popFocus: () => {},
      terminalRows: () => terminalRows,
    });
  });
  return panel;
}

beforeEach(() => {
  env = isolateTestEnv({ prefix: "otherside-config-accounts-" });
});

afterEach(() => {
  panel?.unmount?.();
  panel = undefined;
  env?.restore();
  env = undefined;
});

describe("config Details page provider accounts", () => {
  it("does not flash unconfigured providers while credentials are loading", () => {
    const rows = detailsRows(STATE, "1.0.0", null);
    const providersIdx = rows.findIndex((r) => r.label === "Providers");
    expect(providersIdx).toBeGreaterThan(-1);
    const providerRows = rows.slice(providersIdx + 1);
    expect(providerRows).toHaveLength(1);
    expect(providerRows[0]).toMatchObject({ label: "Accounts", value: "checking", muted: true });
  });

  it("hides unconfigured and not-signed-in providers once credentials load", async () => {
    await saveFor("anthropic", { apiKey: "sk-ant-fixture-1" });
    const credentials = await loadAll();
    const rows = detailsRows(STATE, "1.0.0", credentials);
    const providersIdx = rows.findIndex((r) => r.label === "Providers");
    const providerRows = rows.slice(providersIdx + 1);
    expect(providerRows.map((r) => r.label)).toEqual(["Anthropic"]);
    expect(providerRows.some((r) => r.value === "not configured")).toBe(false);
    expect(providerRows.some((r) => r.value === "not logged in")).toBe(false);
  });

  it("lists two and three accounts for a provider with /model naming and numbering", async () => {
    await saveFor("anthropic", { apiKey: "sk-ant-fixture-std" });
    await addExtraSignIn("anthropic", extraApiKeyEntry("sk-ant-fixture-two", "Work"));
    const twoCreds = await loadAll();
    const twoRows = detailsRows(STATE, "1.0.0", twoCreds);
    const twoProviders = twoRows.slice(twoRows.findIndex((r) => r.label === "Providers") + 1);
    expect(twoProviders.map((r) => r.label)).toEqual([
      providerSignInName("anthropic", null),
      providerSignInName("anthropic", 2),
    ]);

    await addExtraSignIn("anthropic", extraApiKeyEntry("sk-ant-fixture-three"));
    const threeCreds = await loadAll();
    const threeRows = detailsRows(STATE, "1.0.0", threeCreds);
    const threeProviders = threeRows.slice(threeRows.findIndex((r) => r.label === "Providers") + 1);
    expect(threeProviders.map((r) => r.label)).toEqual([
      providerSignInName("anthropic", null),
      providerSignInName("anthropic", 2),
      providerSignInName("anthropic", 3),
    ]);
  });

  it("shows the unusable reason for an expired extra sign-in, muted", async () => {
    await saveFor("minimax", { apiKey: "sk-minimax-fixture-std" });
    const extraId = await addExtraSignIn("minimax", extraApiKeyEntry("sk-minimax-fixture-expired"));
    markExtraSignInExpired("minimax", extraId);
    const credentials = await loadAll();
    const rows = detailsRows(STATE, "1.0.0", credentials);
    const providerRows = rows.slice(rows.findIndex((r) => r.label === "Providers") + 1);
    const expiredRow = providerRows.find((r) => r.label === providerSignInName("minimax", 2));
    expect(expiredRow).toMatchObject({ value: "expired", muted: true });
  });

  it("excludes unconfigured providers from windowRole choices when credentials are provided", () => {
    const credentials: CredentialsBundle = {
      anthropic: { apiKey: "sk-ant-fixture-only" },
    };
    const executorRow = windowRows(DEFAULT_CONFIG)[0];
    expect(executorRow).toBeDefined();
    let cfg = DEFAULT_CONFIG;
    const seen = new Set<string>();
    for (let i = 0; i < 40; i++) {
      cfg = stepWindowRole(cfg, executorRow!, 1, credentials);
      const serialized = JSON.stringify(cfg.computerUse ?? null);
      if (seen.has(serialized)) break;
      seen.add(serialized);
      const parsed = windowPreferences.safeParse(cfg.computerUse).data;
      if (parsed && "provider" in parsed) {
        expect(parsed.provider).toBe("anthropic");
      }
      if (parsed && "executor" in parsed && parsed.executor) {
        expect((parsed.executor as { provider: string }).provider).toBe("anthropic");
      }
    }
    expect(seen.size).toBeGreaterThan(1);
  });

  it("stays within terminal height at 80x24, 60x16 and 40x12 with 30 accounts and long names", async () => {
    await saveFor("anthropic", { apiKey: "sk-ant-fixture-std" });
    for (let i = 2; i <= 30; i++) {
      await addExtraSignIn(
        "anthropic",
        extraApiKeyEntry(
          `sk-ant-fixture-account-${i}`,
          `Very Long Account Label Number ${String(i).padStart(2, "0")} Test`,
        ),
      );
    }

    for (const [cols, rows] of [
      [80, 24],
      [60, 16],
      [40, 12],
    ] as const) {
      const mountedPanel = await mountConfigPanel(rows);
      const lines = mountedPanel.render(cols);
      expect(lines.length).toBeLessThanOrEqual(rows);
      if (rows >= 24) {
        expect(lines.map(stripAnsi).some((line) => line.includes("below"))).toBe(true);
      }
      mountedPanel.unmount?.();
      panel = undefined;
    }
  });
});

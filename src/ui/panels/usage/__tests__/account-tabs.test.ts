import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extraSignInSupport } from "@/engine/accounts/login.ts";
import { closeSessionSignIns, openSessionSignIns } from "@/engine/accounts/session-sign-in.ts";
import * as output from "@/engine/background/tasks/output-files.ts";
import type { ExtraSignInListing } from "@/engine/contract/login.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as quota from "@/engine/providers/quota-refresh.ts";
import type { LoadState } from "@/engine/session/usage/account.ts";
import * as account from "@/engine/session/usage/account.ts";
import type { PlanQuotaData } from "@/engine/session/usage/plan-quota.ts";
import * as resets from "@/engine/session/usage/resets.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import {
  decodeTerminalInput,
  FRESH_INPUT_DECODE_STATE,
} from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { SPINNER_CYCLE_MS } from "@/ui/chrome/progress/index.ts";
import { providerSignInName } from "@/ui/chrome/sign-in-name.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { createUsagePanel } from "@/ui/panels/usage/string-view.ts";

registerAllProviders();

const SESSION = "00000000-0000-4000-8000-00000000c002";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const restore: (() => void)[] = [];
let home: string;
let previousConfig: string | undefined;
let panel: StringViewPanel | undefined;

function listing(id: string, number: number, kind = "oauth"): ExtraSignInListing {
  return {
    id,
    number,
    kind,
    usable: true,
    ownLabel: true,
    label: "Private label",
    kindLabel: kind,
  };
}

function accounts(provider: ProviderId, entries: ExtraSignInListing[], selected?: string): void {
  const support = extraSignInSupport(provider);
  if (!support) throw new Error(`No extra sign-ins for ${provider}`);
  const list = spyOn(support, "list").mockReturnValue(entries);
  restore.push(() => list.mockRestore());
  if (selected) openSessionSignIns(SESSION, { [provider]: selected });
  dispatch({ type: "engine/setSlice", key: "broker", value: { provider, model: "fixture-model" } });
}

/** Every read of an extra; the standard sign-in's reads run for real. */
function extraReads() {
  const read = mock(
    async (_provider: ProviderId, _id: string): Promise<LoadState<unknown>> => ({
      status: "loaded",
      source: "unsupported",
      data: null,
    }),
  );
  const { loadProviderUsage } = account;
  const load = spyOn(account, "loadProviderUsage").mockImplementation((async (
    provider: ProviderId,
    id?: string,
  ) =>
    id === undefined
      ? loadProviderUsage(provider)
      : read(provider, id)) as typeof loadProviderUsage);
  restore.push(() => load.mockRestore());
  return read;
}

function plan(utilization: number): PlanQuotaData {
  return { level: null, windows: [{ label: "Weekly", limit: { utilization, resetsAt: null } }] };
}

function mount(initialTab?: string): void {
  panel = createUsagePanel(() => {}, { initialTab });
  panel.mount?.({ requestRender() {}, pushFocus() {}, popFocus() {}, terminalRows: () => 60 });
}

function press(value: string): void {
  const [events] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, value);
  for (const event of events) if (event.kind === "key") panel!.handleKey(event);
}

function text(width = 100): string {
  return panel!.render(width).map(stripAnsi).join("\n");
}

const settle = () => Bun.sleep(SPINNER_CYCLE_MS + 20);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "usage-accounts-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = home;
  const active = spyOn(output, "getActiveSessionId").mockReturnValue(SESSION);
  const { engine, usage } = appStore.getState();
  dispatch({ type: "usage/setByProvider", value: {} });
  dispatch({ type: "usage/setOfflineByProvider", value: {} });
  restore.push(
    () => active.mockRestore(),
    () => dispatch({ type: "engine/setSlice", key: "broker", value: engine.broker }),
    () => dispatch({ type: "usage/setByProvider", value: usage.byProvider }),
    () => dispatch({ type: "usage/setOfflineByProvider", value: usage.offlineByProvider }),
  );
  quota.resetQuotaRefreshMetaForTests();
  resets.resetUsageResetsForTests();
});

afterEach(() => {
  panel?.unmount?.();
  panel = undefined;
  closeSessionSignIns(SESSION);
  for (const undo of restore.splice(0)) undo();
  quota.setQuotaRefresherForTests("xai", null);
  quota.resetQuotaRefreshMetaForTests();
  resets.resetUsageResetsForTests();
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(home);
});

describe("usage by sign-in", () => {
  it("opens General for current with no standard sign-in or pin, without reading an extra", () => {
    accounts("codex", [listing("x4", 2), listing("x9", 3)]);
    const read = extraReads();
    mount("current");
    expect(text()).toContain("Current session (all providers)");
    expect(read).not.toHaveBeenCalled();
  });

  it("opens General for a missing pin without reading the standard sign-in or another extra", async () => {
    await saveFor("codex", { apiKey: "fixture-key" });
    accounts("codex", [listing("x4", 2)], "x9");
    const read = extraReads();
    const standard = spyOn(quota, "refreshProviderQuota");
    restore.push(() => standard.mockRestore());
    mount("current");
    expect(text()).toContain("Current session (all providers)");
    expect(read).not.toHaveBeenCalled();
    expect(standard).not.toHaveBeenCalled();
  });

  it("isolates out-of-order loads, retained errors and resets across the standard and two extras", async () => {
    await saveFor("xai", { accessToken: "fixture", refreshToken: "fixture", expiresAt: 0 });
    const entries = [listing("x4", 2), listing("x9", 3)];
    accounts("xai", entries, "x4");
    let standardReads = 0;
    quota.setQuotaRefresherForTests("xai", {
      fetch: async () => {
        standardReads++;
        return plan(11);
      },
      apply() {},
    });
    const resetRead = spyOn(resets, "refreshResetStatus").mockResolvedValue(undefined);
    const snapshot = spyOn(resets, "usageResetsSnapshot").mockReturnValue({
      available: 1,
      checkedAt: "2026-01-01",
      offers: [],
    });
    restore.push(
      () => resetRead.mockRestore(),
      () => snapshot.mockRestore(),
    );
    const first = Promise.withResolvers<LoadState<unknown>>();
    const read = extraReads()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ status: "loaded", source: "network", data: plan(91) })
      .mockResolvedValueOnce({ status: "error", message: "fixture offline", data: plan(91) });
    mount();
    expect(read.mock.calls).toEqual([["xai", "x4"]]);
    expect(text()).toContain([2, 3].map((n) => providerSignInName("xai", n)).join("   "));
    expect(text()).not.toContain("Private label");
    press(RIGHT);
    press(LEFT);
    press(RIGHT);
    await settle();
    expect(text()).toContain("91% used");
    first.resolve({ status: "loaded", source: "network", data: plan(32) });
    await Bun.sleep(0);
    expect(text()).not.toContain("32% used");
    press("u");
    press("r");
    press("R");
    expect(text()).toContain("Refreshing usage");
    expect(text()).toContain("91% used");
    await settle();
    expect(text()).toContain("fixture offline");
    expect(text()).toContain("91% used");
    expect(read.mock.calls).toEqual([
      ["xai", "x4"],
      ["xai", "x9"],
      ["xai", "x9"],
    ]);
    press(LEFT);
    expect(text()).toContain("32% used");
    expect(text()).not.toContain("fixture offline");
    expect(standardReads).toBe(0);
    expect(resetRead).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    press(LEFT);
    await settle();
    expect(text()).toContain("11% used");
    expect(standardReads).toBe(1);
    expect(resetRead).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalled();
    press(RIGHT);
    expect(text()).toContain("32% used");
    expect(text()).not.toContain("Resets:");
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("keeps the current extra visible and selected by ID on a narrow resize and renumbering", async () => {
    const entries = Array.from({ length: 11 }, (_, i) => listing(`x${i + 4}`, i + 2));
    accounts("codex", entries, "x14");
    const read = extraReads().mockResolvedValue({
      status: "loaded",
      source: "network",
      data: { primary: { utilization: 63, resetsAt: null } },
    });
    const standard = appStore.getState().usage.codex;
    mount("current");
    await settle();
    expect(text(28)).toContain(providerSignInName("codex", 12));
    expect(text(200)).not.toContain(" General   Codex   ");
    expect(text()).toContain("63% used");
    entries.splice(0, entries.length, listing("x14", 2));
    press("r");
    expect(read.mock.calls).toEqual([
      ["codex", "x14"],
      ["codex", "x14"],
    ]);
    expect(text(28)).toContain(providerSignInName("codex", 2));
    expect(text()).toContain("63% used");
    expect(appStore.getState().usage.codex).toBe(standard);
    entries.splice(0, 1, listing("x17", 2));
    press("r");
    expect(text()).toContain("Current session (all providers)");
    expect(text()).not.toContain("63% used");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("honors an explicit History selection even when the session uses an extra", () => {
    accounts("codex", [listing("x7", 2)], "x7");
    const read = extraReads();
    mount("history");
    expect(text()).toContain("Period");
    expect(read).not.toHaveBeenCalled();
  });

  it("opens the only extra without inventing a standard tab or assigning provider totals to it", async () => {
    accounts("deepseek", [listing("x7", 2, "api_key")], "x7");
    const read = extraReads().mockResolvedValue({
      status: "loaded",
      source: "network",
      data: { isAvailable: true, rows: [] },
    });
    mount("general");
    expect(read).not.toHaveBeenCalled();
    press(RIGHT);
    await settle();
    expect(read.mock.calls).toEqual([["deepseek", "x7"]]);
    expect(text()).toContain(`General   ${providerSignInName("deepseek", 2)}   History`);
    expect(text()).toContain("Wallet");
    expect(text()).not.toContain("Session totals");
    expect(text()).not.toContain("tokens");
  });

  it("shows an extra subscription beside a standard API key and an unsupported extra", async () => {
    await saveFor("anthropic", { apiKey: "fixture-key" });
    accounts("anthropic", [listing("x1", 2), listing("x2", 3, "api_key")]);
    const read = extraReads().mockResolvedValueOnce({
      status: "loaded",
      source: "network",
      data: { fiveHour: { utilization: 72, resetsAt: null } },
    });
    mount("current");
    expect(text()).toContain("0 tokens");
    expect(read).not.toHaveBeenCalled();
    press(RIGHT);
    await settle();
    expect(text()).toContain("72% used");
    press(RIGHT);
    await settle();
    expect(text()).toContain("Live quota unavailable for this account.");
    expect(text()).not.toContain("72% used");
    expect(text()).not.toContain("tokens");
    expect(text()).not.toContain("to refresh");
    expect(read.mock.calls).toEqual([
      ["anthropic", "x1"],
      ["anthropic", "x2"],
    ]);
  });
});

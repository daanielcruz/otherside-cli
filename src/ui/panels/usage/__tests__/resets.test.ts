import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import type { UsageReset, UsageResetStatus } from "@/engine/contract/usage-resets.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import {
  QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS,
  resetQuotaRefreshMetaForTests,
  setQuotaRefresherForTests,
  setQuotaRefreshNowForTests,
} from "@/engine/providers/quota-refresh.ts";
import type { PlanQuotaData } from "@/engine/session/usage/plan-quota.ts";
import {
  resetUsageResetsForTests,
  setUsageResetsForTests,
  setUsageResetsNowForTests,
} from "@/engine/session/usage/resets.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { dispatch } from "@/store/app-store/index.ts";
import {
  decodeTerminalInput,
  FRESH_INPUT_DECODE_STATE,
} from "@/terminal-runtime/input/key-decoder.ts";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { SPINNER_CYCLE_MS } from "@/ui/chrome/progress/index.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { formatUsageResetText } from "@/ui/panels/usage/data.ts";
import { createUsagePanel } from "@/ui/panels/usage/string-view.ts";
import { Color } from "@/ui/theme/theme.ts";

registerAllProviders();

const EXPIRES = "2099-03-04T00:00:00.000Z";
const RENEWS = "2099-04-01T00:00:00.000Z";
const FIVE_HOUR: UsageReset = {
  id: "fixture-five-hour",
  label: "5-hour reset",
  refills: "5-hour limit",
  left: 2,
  expiresAtEpochMs: Date.parse(EXPIRES),
  usable: true,
};
const WEEKLY: UsageReset = {
  id: "fixture-weekly",
  label: "weekly reset",
  refills: "5-hour and weekly limits",
  left: 1,
  usable: false,
  note: "Usable once you reach a limit it refills.",
};
const { expiresAtEpochMs: _expiry, ...NO_EXPIRY } = FIVE_HOUR;
const payload: PlanQuotaData = {
  level: null,
  windows: [{ label: "Weekly", limit: { utilization: 42, resetsAt: null } }],
};
const HINT = "u to use a reset";

let panel: StringViewPanel | undefined;
let home = "";
let previousConfig: string | undefined;
let now = 100_000;
let status: UsageResetStatus | null = null;
let statusReads = 0;
let closed = 0;
const originalColorLevel = chalk.level;

beforeAll(() => {
  chalk.level = 3;
});

afterAll(() => {
  chalk.level = originalColorLevel;
});

beforeEach(() => {
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  home = mkdtempSync(join(tmpdir(), "usage-resets-"));
  process.env.OTHERSIDE_CONFIG_DIR = home;
  resetQuotaRefreshMetaForTests();
  resetUsageResetsForTests();
  now = 100_000;
  status = null;
  statusReads = 0;
  closed = 0;
  setQuotaRefreshNowForTests(() => now);
  setUsageResetsNowForTests(() => now);
  setQuotaRefresherForTests("xai", { fetch: async () => payload, apply: () => {} });
  setUsageResetsForTests("xai", {
    ready: () => true,
    status: async () => {
      statusReads++;
      return status;
    },
    perform: async () => ({ outcome: "reset", message: "" }),
  });
  dispatch({
    type: "engine/setSlice",
    key: "broker",
    value: { provider: "xai", model: "fixture-model" },
  });
});

afterEach(() => {
  panel?.unmount?.();
  panel = undefined;
  setQuotaRefresherForTests("xai", null);
  resetQuotaRefreshMetaForTests();
  resetUsageResetsForTests();
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(home);
});

async function mounted(next: UsageResetStatus | null): Promise<StringViewPanel> {
  status = next;
  panel = createUsagePanel(() => closed++, { initialTab: "current" });
  panel.mount?.({
    requestRender: () => {},
    pushFocus: () => {},
    popFocus: () => {},
    terminalRows: () => 40,
  });
  await Bun.sleep(SPINNER_CYCLE_MS + 20);
  return panel;
}

function press(surface: StringViewPanel, value: string): void {
  const [events] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, value);
  for (const event of events) if (event.kind === "key") surface.handleKey(event);
}

function lines(surface: StringViewPanel, width = 100): string[] {
  return surface.render(width).map((line) => stripAnsi(line).trimEnd());
}

function text(surface: StringViewPanel, width = 100): string {
  return lines(surface, width).join("\n");
}

const date = (iso: string) => formatUsageResetText(iso, true, true);

describe("resets on a provider's usage tab", () => {
  it("shows nothing while the count is unknown, and the key does nothing", async () => {
    const surface = await mounted(null);
    expect(text(surface)).toContain("42% used");
    expect(text(surface)).not.toContain("Resets:");
    expect(text(surface)).not.toContain(HINT);
    press(surface, "u");
    expect(text(surface)).not.toContain("Use a");
  });

  it("shows the count left with the soonest expiry, and why an offer waits, dimmed", async () => {
    const later = { ...FIVE_HOUR, id: "fixture-later", expiresAtEpochMs: Date.parse(RENEWS) };
    const surface = await mounted({ available: 4, resets: [FIVE_HOUR, WEEKLY, later] });
    expect(text(surface)).toContain(`Resets: 4 left · Next expires ${date(EXPIRES)}`);
    expect(surface.render(100).join("\n")).toContain(
      renderTextWithStyles("Weekly reset · Usable once you reach a limit it refills.", {
        color: Color.muted,
      }),
    );
  });

  it("shows the count alone when no offer expires", async () => {
    const surface = await mounted({ available: 2, resets: [NO_EXPIRY] });
    expect(lines(surface)).toContain("  Resets: 2 left");
  });

  it("shows none left, with when another comes", async () => {
    const surface = await mounted({
      available: 0,
      resets: [],
      renewsAtEpochMs: Date.parse(RENEWS),
    });
    expect(text(surface)).toContain(`Resets: none left · Another on ${date(RENEWS)}`);
    expect(text(surface)).not.toContain(HINT);
  });

  it("offers the key only when the first offer can be used now", async () => {
    const waiting = await mounted({ available: 3, resets: [WEEKLY, FIVE_HOUR] });
    expect(text(waiting)).toContain("Resets: 3 left");
    expect(text(waiting)).not.toContain(HINT);
    press(waiting, "u");
    expect(text(waiting)).not.toContain("Use a");
    waiting.unmount?.();
    resetUsageResetsForTests();
    setUsageResetsForTests("xai", {
      ready: () => true,
      status: async () => ({ available: 3, resets: [FIVE_HOUR, WEEKLY] }),
      perform: async () => ({ outcome: "reset", message: "" }),
    });
    const usable = await mounted(null);
    expect(text(usable)).toContain(HINT);
  });

  it("opens the same confirmation on the key, and Escape returns to the tab", async () => {
    const surface = await mounted({ available: 3, resets: [FIVE_HOUR, WEEKLY] });
    press(surface, "u");
    expect(text(surface)).toContain("Use a 5-hour reset?");
    expect(text(surface)).toContain("Refills your 5-hour limit now. This uses 1 of your 2.");
    expect(text(surface)).toContain("❯ Keep it");
    surface.handleKey({
      kind: "key",
      name: "escape",
      fn: false,
      ctrl: false,
      meta: false,
      shift: false,
      option: false,
      super: false,
      sequence: "\x1b",
      raw: undefined,
      isPasted: false,
    });
    expect(text(surface)).toContain("Resets: 3 left");
    expect(closed).toBe(0);
  });

  it("uses it from the tab once, then closes the panel", async () => {
    let performs = 0;
    setUsageResetsForTests("xai", {
      ready: () => true,
      status: async () => ({ available: 3, resets: [FIVE_HOUR, WEEKLY] }),
      perform: async () => {
        performs++;
        return { outcome: "reset", message: "" };
      },
    });
    const surface = await mounted(null);
    press(surface, "u");
    press(surface, "\x1b[B");
    press(surface, "\r");
    press(surface, "\r");
    await Bun.sleep(20);
    expect(performs).toBe(1);
    expect(closed).toBe(1);
  });

  it("reads the count again on refresh", async () => {
    const surface = await mounted({ available: 2, resets: [NO_EXPIRY] });
    expect(statusReads).toBe(1);
    status = { available: 1, resets: [{ ...NO_EXPIRY, left: 1 }] };
    now += QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS + 1;
    press(surface, "r");
    await Bun.sleep(SPINNER_CYCLE_MS + 20);
    expect(statusReads).toBe(2);
    expect(text(surface)).toContain("Resets: 1 left");
  });
});

describe("the usage tab frame with resets", () => {
  const known: UsageResetStatus = { available: 2, resets: [NO_EXPIRY, WEEKLY] };

  function bodyFrom(rendered: string[]): string[] {
    const start = rendered.findIndex((line) => line.includes("Weekly"));
    return rendered.slice(start);
  }

  it("draws at 80 columns", async () => {
    const surface = await mounted(known);
    expect(bodyFrom(lines(surface, 80))).toEqual([
      "  Weekly",
      `  ${"█".repeat(21)}${"░".repeat(29)} 42% used`,
      "",
      "  Resets: 2 left",
      "  Weekly reset · Usable once you reach a limit it refills.",
      "",
      "  ←/→/tab to switch · r to refresh · u to use a reset · Esc to close",
      "",
    ]);
  });

  it("wraps at a narrow width", async () => {
    const surface = await mounted(known);
    expect(bodyFrom(lines(surface, 40))).toEqual([
      "  Weekly",
      `  ${"█".repeat(10)}${"░".repeat(14)} 42% used`,
      "",
      "  Resets: 2 left",
      "  Weekly reset · Usable once you reach",
      "  a limit it refills.",
      "",
      "  ←/→/tab to switch · r to refresh",
      "  u to use a reset · Esc to close",
      "",
    ]);
  });
});

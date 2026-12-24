import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import {
  resetQuotaRefreshMetaForTests,
  setQuotaRefresherForTests,
  setQuotaRefreshNowForTests,
} from "@/engine/providers/quota-refresh.ts";
import type { PlanQuotaData } from "@/engine/session/usage/plan-quota.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { dispatch } from "@/store/app-store/index.ts";
import {
  decodeTerminalInput,
  FRESH_INPUT_DECODE_STATE,
} from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { anyFrameClientAnimating } from "@/ui/chrome/progress/frame-clients.ts";
import { SPINNER_CYCLE_MS } from "@/ui/chrome/progress/index.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { formatUsageResetText } from "@/ui/panels/usage/data.ts";
import { createUsagePanel } from "@/ui/panels/usage/string-view.ts";

registerAllProviders();

const payload: PlanQuotaData = {
  level: null,
  windows: [{ label: "Weekly", limit: { utilization: 42, resetsAt: null } }],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function settle(): Promise<void> {
  await Bun.sleep(SPINNER_CYCLE_MS + 20);
}

function press(panel: StringViewPanel, value: string): void {
  const [events] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, value);
  for (const event of events) {
    if (event.kind === "key") panel.handleKey(event);
  }
}

function text(panel: StringViewPanel, width = 100): string {
  return panel.render(width).map(stripAnsi).join("\n");
}

let panel: StringViewPanel | undefined;
let home = "";
let previousConfig: string | undefined;
let now = 100_000;
let renders = 0;

beforeEach(() => {
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  home = mkdtempSync(join(tmpdir(), "usage-panel-"));
  process.env.OTHERSIDE_CONFIG_DIR = home;
  resetQuotaRefreshMetaForTests();
  now = 100_000;
  renders = 0;
  setQuotaRefreshNowForTests(() => now);
  dispatch({
    type: "engine/setSlice",
    key: "broker",
    value: { provider: "zai", model: "fixture-model" },
  });
});

afterEach(() => {
  panel?.unmount?.();
  panel = undefined;
  setQuotaRefresherForTests("zai", null);
  resetQuotaRefreshMetaForTests();
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(home);
});

function mount(): StringViewPanel {
  panel = createUsagePanel(() => {}, { initialTab: "current" });
  panel.mount?.({
    requestRender: () => {
      renders++;
    },
    pushFocus: () => {},
    popFocus: () => {},
    terminalRows: () => 40,
  });
  return panel;
}

describe("usage refresh lifecycle", () => {
  it("animates a cold load until data arrives", async () => {
    const pending = deferred<PlanQuotaData>();
    setQuotaRefresherForTests("zai", { fetch: () => pending.promise, apply: () => {} });
    const surface = mount();
    expect(text(surface)).toContain("Loading usage…");
    expect(anyFrameClientAnimating()).toBe(true);
    pending.resolve(payload);
    await settle();
    expect(text(surface)).toContain("42% used");
    expect(text(surface)).not.toContain("Loading usage");
    expect(anyFrameClientAnimating()).toBe(false);
  });

  it("shows pending refresh immediately without removing bars and ignores repeated R/r", async () => {
    let calls = 0;
    const pending = deferred<PlanQuotaData>();
    setQuotaRefresherForTests("zai", {
      fetch: () => {
        calls++;
        return calls === 1 ? Promise.resolve(payload) : pending.promise;
      },
      apply: () => {},
    });
    const surface = mount();
    await settle();
    now += 30_000;
    const before = renders;
    press(surface, "R");
    expect(renders).toBeGreaterThan(before);
    expect(text(surface)).toContain("Refreshing usage…");
    expect(text(surface)).toContain("42% used");
    expect(anyFrameClientAnimating()).toBe(true);
    press(surface, "r");
    press(surface, "R");
    expect(calls).toBe(2);
    pending.resolve(payload);
    await settle();
    expect(text(surface)).not.toContain("Usage updated.");
    expect(text(surface)).not.toContain("cached usage");
    expect(text(surface)).toContain("42% used");
    expect(anyFrameClientAnimating()).toBe(false);
  });

  it("animates cached refresh without another network request or a completion notice", async () => {
    let calls = 0;
    setQuotaRefresherForTests("zai", {
      fetch: async () => {
        calls++;
        return payload;
      },
      apply: () => {},
    });
    const surface = mount();
    await settle();
    press(surface, "r");
    await Bun.sleep(0);
    expect(text(surface)).toContain("Refreshing usage…");
    expect(text(surface)).toContain("42% used");
    expect(anyFrameClientAnimating()).toBe(true);
    const firstFrame = text(surface);
    await Bun.sleep(SPINNER_CYCLE_MS / 4);
    expect(text(surface)).not.toBe(firstFrame);
    expect(anyFrameClientAnimating()).toBe(true);
    press(surface, "R");
    expect(calls).toBe(1);
    await settle();
    expect(text(surface)).not.toContain("cached usage");
    expect(text(surface)).not.toContain("Usage updated.");
    expect(text(surface)).not.toContain("Refreshing usage…");
    expect(text(surface)).toContain("42% used");
    expect(anyFrameClientAnimating()).toBe(false);
  });

  it("preserves last-known bars and an actionable error after a failed refresh", async () => {
    let calls = 0;
    setQuotaRefresherForTests("zai", {
      fetch: async () => {
        if (++calls > 1) throw new Error("fixture timeout");
        return payload;
      },
      apply: () => {},
    });
    const surface = mount();
    await settle();
    now += 30_000;
    press(surface, "r");
    await settle();
    const fetchedAt = formatUsageResetText(new Date(100_000).toISOString(), false, true);
    expect(text(surface)).toContain(`Refresh failed · showing usage from ${fetchedAt}`);
    expect(text(surface)).toContain("fixture timeout");
    expect(text(surface)).toContain("42% used");
    expect(anyFrameClientAnimating()).toBe(false);
  });

  it("reports a cold-load error without claiming to have cached data", async () => {
    setQuotaRefresherForTests("zai", {
      fetch: async () => {
        throw new Error("fixture offline");
      },
      apply: () => {},
    });
    const surface = mount();
    await settle();
    expect(text(surface)).toContain("fixture offline");
    expect(text(surface)).not.toContain("last-known");
    expect(anyFrameClientAnimating()).toBe(false);
  });

  it("releases animation and discards late results on unmount", async () => {
    const pending = deferred<PlanQuotaData>();
    setQuotaRefresherForTests("zai", { fetch: () => pending.promise, apply: () => {} });
    const surface = mount();
    await settle();
    expect(anyFrameClientAnimating()).toBe(true);
    surface.unmount?.();
    const before = renders;
    expect(anyFrameClientAnimating()).toBe(false);
    pending.resolve(payload);
    await settle();
    expect(renders).toBe(before);
    expect(text(surface)).not.toContain("42% used");
  });

  it("keeps a cached refresh failure visible during the retry cooldown", async () => {
    let calls = 0;
    setQuotaRefresherForTests("zai", {
      fetch: async () => {
        if (++calls > 1) throw new Error("fixture timeout");
        return payload;
      },
      apply: () => {},
    });
    const surface = mount();
    await settle();
    now += 30_000;
    press(surface, "r");
    await settle();
    press(surface, "R");
    await settle();
    expect(calls).toBe(2);
    expect(text(surface)).toContain("fixture timeout");
    expect(text(surface)).toContain("42% used");
    expect(text(surface)).not.toContain("Usage updated.");
    expect(anyFrameClientAnimating()).toBe(false);
  });

  it("only animates the visible loading tab", async () => {
    const pending = deferred<PlanQuotaData>();
    setQuotaRefresherForTests("zai", { fetch: () => pending.promise, apply: () => {} });
    const surface = mount();
    press(surface, "\x1b[D");
    expect(anyFrameClientAnimating()).toBe(false);
    press(surface, "\x1b[C");
    expect(anyFrameClientAnimating()).toBe(true);
    pending.resolve(payload);
    await settle();
    expect(anyFrameClientAnimating()).toBe(false);
  });

  it("keeps animating when the network outlasts the feedback cycle", async () => {
    const pending = deferred<PlanQuotaData>();
    setQuotaRefresherForTests("zai", { fetch: () => pending.promise, apply: () => {} });
    const surface = mount();
    await settle();
    expect(text(surface)).toContain("Loading usage…");
    expect(anyFrameClientAnimating()).toBe(true);
    pending.resolve(payload);
    await Bun.sleep(0);
    expect(text(surface)).toContain("42% used");
    expect(anyFrameClientAnimating()).toBe(false);
  });

  it("cancels cached-feedback timers when the panel closes", async () => {
    setQuotaRefresherForTests("zai", { fetch: async () => payload, apply: () => {} });
    const surface = mount();
    await settle();
    press(surface, "r");
    await Bun.sleep(0);
    expect(anyFrameClientAnimating()).toBe(true);
    surface.unmount?.();
    const before = renders;
    await settle();
    expect(renders).toBe(before);
    expect(anyFrameClientAnimating()).toBe(false);
  });

  it("fits the refresh surface after a narrow resize", async () => {
    setQuotaRefresherForTests("zai", { fetch: async () => payload, apply: () => {} });
    const surface = mount();
    await settle();
    expect(text(surface, 48)).toContain("42% used");
    expect(surface.render(48).length).toBeLessThanOrEqual(40);
  });
});

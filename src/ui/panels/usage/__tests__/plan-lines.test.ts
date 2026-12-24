import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  setSystemTime,
  spyOn,
} from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import { fetchAntigravityUsage } from "@/engine/providers/antigravity/usage.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { fetchCodexUsage } from "@/engine/providers/codex/usage.ts";
import { fetchKimiUsage } from "@/engine/providers/kimi/usage.ts";
import { parseOpenCodeGoUsagePayload } from "@/engine/providers/opencode-go/usage.ts";
import { emptyProviderUsage, emptyTokenTotals } from "@/engine/session/usage/provider.ts";
import { type ContextUsageSnapshot, mainContextSnapshot } from "@/engine/session/usage/snapshot.ts";
import { errorMessage } from "@/kernel/std/errno.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { spinnerFrame } from "@/ui/chrome/progress/index.ts";
import type {
  AntigravityUsageLoadState,
  LoadState,
  PlanQuotaLoadState,
} from "@/ui/panels/usage/data.ts";
import {
  anthropicPlanLines,
  antigravityPlanLines,
  codexPlanLines,
  deepseekLines,
  kimiPlanLines,
  planQuotaLines,
  usageLoadLines,
} from "@/ui/panels/usage/plan-lines.ts";
import { Color } from "@/ui/theme/theme.ts";

function tabText(provider: ProviderId, state: LoadState<unknown>, body: string[] = []): string {
  return usageLoadLines({ provider, state, body, width: 80 }).map(stripAnsi).join("\n");
}

describe("Antigravity usage errors", () => {
  const previousForceHyperlink = process.env.FORCE_HYPERLINK;

  beforeAll(() => {
    process.env.FORCE_HYPERLINK = "1";
  });

  afterAll(() => {
    if (previousForceHyperlink === undefined) delete process.env.FORCE_HYPERLINK;
    else process.env.FORCE_HYPERLINK = previousForceHyperlink;
  });

  it("keep the page that verifies the account whole and linked", () => {
    const verifyAt = `https://accounts.google.com/signin/continue?plt=${"q".repeat(120)}`;
    const lines = usageLoadLines({
      provider: "antigravity",
      state: {
        status: "error",
        data: null,
        message: `Verify your account to continue. — verify at ${verifyAt}`,
      },
      body: [],
      width: 60,
    });
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.map(stripAnsi).join("")).toContain(verifyAt);
    for (const line of lines.filter((row) => /q{10}/.test(stripAnsi(row)))) {
      expect(line).toContain(`\x1b]8;;${verifyAt}`);
    }
  });
});

describe("context on a provider activity tab", () => {
  beforeAll(() => registerAllProviders());
  const route = { provider: "antigravity", model: "gemini-4-carbon" } as const;
  const usage = { ...emptyTokenTotals(), requestCount: 21, inputTokens: 1_100_988 };
  const current = mainContextSnapshot(usage, route);

  function activity(context?: ContextUsageSnapshot): string {
    return antigravityPlanLines({ status: "loaded", data: null }, 80, {
      ...route,
      usage,
      offlineUsage: emptyProviderUsage(),
      context,
    })
      .map(stripAnsi)
      .join("\n");
  }

  it("never uses accumulated spend for an inactive, invalidated or small context", () => {
    for (const value of [undefined, null, 0, 52_428]) {
      const text = activity(value === undefined ? undefined : { ...current, contextTokens: value });
      expect(text).toContain("Current session");
      expect(text).not.toContain("context window");
    }
  });

  it("only warns for the measured provider and model", () => {
    expect(activity(current)).toContain("100% of your context window");
    expect(activity({ ...current, contextTokens: 1_000_000 })).toContain(
      "95% of your context window",
    );
    expect(
      activity(mainContextSnapshot(usage, { ...route, model: "gemini-4-neon" })),
    ).not.toContain("context window");
    expect(
      activity(mainContextSnapshot(usage, { ...route, provider: "google-cloud" })),
    ).not.toContain("context window");
    expect(activity(mainContextSnapshot(usage))).not.toContain("context window");
  });
});

describe("usage refresh presentation", () => {
  it("keeps errors visible when an account has credits but no quota groups", () => {
    const state: AntigravityUsageLoadState = {
      status: "error",
      data: { groups: [], creditBalance: 10 },
      message: "fixture timeout",
    };
    const body = antigravityPlanLines(state, 80);
    expect(body.join("\n")).not.toContain("Current session");
    const text = tabText("antigravity", state, body);
    expect(text).toContain("Google One AI credits: 10");
    expect(text).toContain("fixture timeout");
  });

  it("adds a shared animation without changing the rendered quota rows", () => {
    const body = ["Weekly", "42% used"];
    const lines = usageLoadLines({
      provider: "zai",
      state: { status: "loading", data: {} },
      body,
      width: 80,
    }).map(stripAnsi);
    expect(lines[0]).toMatch(/^[◰◳◲◱] Refreshing usage…$/);
    expect(lines.slice(2)).toEqual(body);
  });

  it.each(["network", "cache"] as const)("shows no completion notice for %s results", (source) => {
    const body = ["Weekly", "42% used"];
    expect(
      usageLoadLines({
        provider: "zai",
        state: { status: "loaded", data: {}, source },
        body,
        width: 80,
      }),
    ).toEqual(body);
  });

  it("renders plan-quota refresh errors beside retained data", () => {
    const state: PlanQuotaLoadState = {
      status: "error",
      message: "fixture timeout",
      data: {
        level: null,
        windows: [{ label: "Weekly", limit: { utilization: 42, resetsAt: null } }],
      },
    };
    const text = tabText("zai", state, planQuotaLines(state, 80));
    expect(text).toContain("42% used");
    expect(text).toContain("fixture timeout");
  });
});

describe("failed refresh wording", () => {
  const offline = "getaddrinfo ENOTFOUND api.example.com";
  const failed = <T>(data: T) => ({ status: "error", data, message: offline }) as const;
  const open = { utilization: 42, resetsAt: null };
  const tabs: [ProviderId, LoadState<unknown>, () => string[]][] = [
    [
      "anthropic",
      failed({ fiveHour: open }),
      () => anthropicPlanLines(failed({ fiveHour: open }), 80),
    ],
    ["codex", failed({ primary: open }), () => codexPlanLines(failed({ primary: open }), 80)],
    [
      "kimi",
      failed({ summary: { label: "Weekly limit", used: 42, limit: 100 }, limits: [] }),
      () =>
        kimiPlanLines(
          failed({ summary: { label: "Weekly limit", used: 42, limit: 100 }, limits: [] }),
          80,
        ),
    ],
    [
      "zai",
      failed({ level: null, windows: [{ label: "Weekly", limit: open }] }),
      () =>
        planQuotaLines(failed({ level: null, windows: [{ label: "Weekly", limit: open }] }), 80),
    ],
    [
      "antigravity",
      failed({ groups: [], creditBalance: 10 }),
      () => antigravityPlanLines(failed({ groups: [], creditBalance: 10 }), 80),
    ],
    [
      "deepseek",
      failed({ isAvailable: true, rows: [] }),
      () => deepseekLines(failed({ isAvailable: true, rows: [] })),
    ],
  ];

  it.each(
    tabs,
  )("%s names an unreachable host once, without the raw code", (provider, state, body) => {
    const text = tabText(provider, state, body());
    expect(text.split("Couldn't reach api.example.com").length - 1).toBe(1);
    expect(text).not.toContain("ENOTFOUND");
    expect(text).not.toContain("getaddrinfo");
  });

  it.each(tabs)("%s reports a failed cold load in the same words", (provider) => {
    const text = tabText(provider, { status: "error", data: null, message: offline });
    expect(text).toBe("Couldn't reach api.example.com");
  });

  it("names the provider when a network failure carries no host", () => {
    const text = tabText("codex", {
      status: "error",
      data: null,
      message: "Unable to connect. Is the computer able to access the url?",
    });
    expect(text).toBe("Couldn't reach Codex");
  });

  it("keeps the raw message for a failure it cannot name", () => {
    const text = tabText("anthropic", { status: "error", data: null, message: "HTTP 500" });
    expect(text).toBe("Unable to update Anthropic usage: HTTP 500");
  });
});

describe("signed-out refresh wording", () => {
  const initialKind = getRuntimeKind();
  const SIGNED_OUT_ENV = ["OTHERSIDE_KIMI_API_KEY", "KIMI_API_KEY"] as const;
  const savedEnv = new Map<string, string | undefined>();
  let configDir: string;
  let fetchSpy: Mock<typeof fetch>;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "usage-signed-out-"));
    savedEnv.set("OTHERSIDE_CONFIG_DIR", process.env.OTHERSIDE_CONFIG_DIR);
    process.env.OTHERSIDE_CONFIG_DIR = configDir;
    for (const name of SIGNED_OUT_ENV) {
      savedEnv.set(name, process.env[name]);
      delete process.env[name];
    }
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => {
      throw new Error("a signed-out usage refresh must fail before any request");
    }) as unknown as typeof fetch);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    savedEnv.clear();
    setRuntimeKind(initialKind);
    removeScratch(configDir);
  });

  const signedOut: [ProviderId, () => Promise<unknown>, string][] = [
    ["codex", fetchCodexUsage, "Codex is not logged in. Run /login codex to view usage."],
    [
      "antigravity",
      fetchAntigravityUsage,
      "Antigravity is not logged in. Run /login antigravity to view usage.",
    ],
    ["kimi", fetchKimiUsage, "Kimi is not configured. Run /login kimi to view usage."],
  ];

  for (const kind of ["interactive", "print", "acp"] as const) {
    it.each(
      signedOut,
    )(`%s names its own signed-out failure in ${kind} mode`, async (provider, refresh, expected) => {
      setRuntimeKind(kind);
      const message = await refresh().then(
        () => "refresh succeeded",
        (error: unknown) => errorMessage(error),
      );
      expect(tabText(provider, { status: "error", data: null, message })).toBe(expected);
    });
  }
});

describe("last-known usage past its reset", () => {
  afterEach(() => setSystemTime());

  const windowsFrom = (resetsAt: string) => ({
    level: null,
    windows: [{ label: "Current week (all models)", limit: { utilization: 100, resetsAt } }],
  });

  it("renders all three OpenCode Go windows and identifies the rate-limited one", () => {
    setSystemTime(new Date(2026, 9, 30, 21, 0));
    const data = parseOpenCodeGoUsagePayload({
      usage: {
        rolling: { status: "ok", percent: 35, resetsAt: "2026-10-31T15:00:00.000Z" },
        weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-11-03T00:00:00.000Z" },
        monthly: { status: "ok", percent: 42, resetsAt: "2026-11-19T00:00:00.000Z" },
      },
    });
    const rendered = planQuotaLines({ status: "loaded", data }, 76).map(stripAnsi).join("\n");
    expect(rendered).toContain("5-hour rolling");
    expect(rendered).toContain("35% used");
    expect(rendered).toContain("Weekly");
    expect(rendered).toContain("100% used");
    expect(rendered).toContain("Rate limited");
    expect(rendered).toContain("Monthly");
    expect(rendered).toContain("42% used");
  });

  it("shows no percentage for a window whose reset has passed", () => {
    setSystemTime(new Date(2026, 10, 3, 12, 0));
    const lines = planQuotaLines(
      { status: "loaded", data: windowsFrom(new Date(2026, 9, 31, 3, 59).toISOString()) },
      80,
    ).map(stripAnsi);
    const text = lines.join("\n");
    expect(text).not.toContain("100% used");
    expect(text).not.toContain("█");
    expect(text).not.toContain("Resets");
    expect(text).toContain("Reset Oct 31 at 3:59am");
    expect(text).toContain("current usage unknown until the next refresh");
  });

  it("keeps the percentage while the window is still open", () => {
    setSystemTime(new Date(2026, 9, 30, 21, 0));
    const lines = planQuotaLines(
      { status: "loaded", data: windowsFrom(new Date(2026, 9, 31, 3, 59).toISOString()) },
      80,
    ).map(stripAnsi);
    expect(lines.join("\n")).toContain("100% used");
    expect(lines.join("\n")).toContain("Resets Oct 31 at 3:59am");
  });

  it("says when the retained usage was fetched", () => {
    setSystemTime(new Date(2026, 10, 3, 12, 0));
    const text = tabText(
      "zai",
      {
        status: "error",
        data: {},
        fetchedAtEpochMs: new Date(2026, 9, 30, 21, 0).getTime(),
        message: "fixture offline",
      },
      ["Weekly"],
    );
    expect(text.split("\n")[0]).toBe("Refresh failed · showing usage from Oct 30 at 9pm");
  });

  it("falls back to last-known wording when the fetch time is unknown", () => {
    const text = tabText("zai", { status: "error", data: {}, message: "fixture offline" }, [
      "Weekly",
    ]);
    expect(text.split("\n")[0]).toBe("Refresh failed · showing last-known usage");
  });
});

describe("usage loading row", () => {
  const originalColorLevel = chalk.level;

  beforeAll(() => {
    chalk.level = 3;
  });

  afterAll(() => {
    chalk.level = originalColorLevel;
  });

  afterEach(() => setSystemTime());

  const idle = { status: "idle", data: null } as const;
  const loadingRow = (label: string) =>
    renderTextWithStyles(spinnerFrame(Date.now()), { color: Color.primary, bold: true }) +
    renderTextWithStyles(` ${label}`, { color: Color.text });

  it("draws the spinner glyph in the working spinner's color and the label as normal text", () => {
    setSystemTime(new Date(2026, 10, 3, 12, 0));
    const [cold] = usageLoadLines({
      provider: "zai",
      state: { status: "loading", data: null },
      body: [],
      width: 80,
    });
    const [refreshing] = usageLoadLines({
      provider: "zai",
      state: { status: "loading", data: {} },
      body: ["Weekly"],
      width: 80,
    });
    expect(cold).toBe(loadingRow("Loading usage…"));
    expect(refreshing).toBe(loadingRow("Refreshing usage…"));
  });

  it.each<[string, () => string[]]>([
    ["anthropic", () => anthropicPlanLines(idle, 80)],
    ["codex", () => codexPlanLines(idle, 80)],
    ["antigravity", () => antigravityPlanLines(idle, 80)],
    ["kimi", () => kimiPlanLines(idle, 80)],
    ["zai", () => planQuotaLines(idle, 80)],
    ["deepseek", () => deepseekLines(idle)],
  ])("%s shows the same row before its first load starts", (_provider, body) => {
    setSystemTime(new Date(2026, 10, 3, 12, 0));
    expect(body()[0]).toBe(loadingRow("Loading usage…"));
  });
});

describe("Codex usage credits line", () => {
  it("renders rounded credit balance below the weekly bar", () => {
    const lines = codexPlanLines(
      {
        status: "loaded",
        data: {
          primary: {
            utilization: 100,
            windowMinutes: 10080,
            resetsAt: "2099-01-01T00:00:00.000Z",
          },
          credits: {
            hasCredits: true,
            unlimited: false,
            balance: "1234.7500000000",
          },
        },
      },
      80,
    ).map(stripAnsi);

    expect(lines.some((line) => line.includes("100% used"))).toBe(true);
    expect(lines).toContain("Credits: 1,235 credits");
  });
});

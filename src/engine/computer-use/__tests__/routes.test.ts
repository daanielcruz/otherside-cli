import { describe, expect, test } from "bun:test";
import {
  confirmWindowQuota,
  resolveWindowEngine,
  resolveWindowRoutes,
  unconfirmedWindowQuotaProviders,
  type WindowRouteChecks,
  windowPreferences,
} from "../routes.ts";

const session = { sessionId: "simulation", provider: "codex", multiProvider: false } as const;
const executor = { provider: "opencode-go", model: "custom-flash" } as const;
function fixture() {
  const facts = { usable: true, tracked: true, vision: true, account: "fixture" };
  const lookup: WindowRouteChecks = {
    catalog: ({ provider, model }) => ({
      provider,
      id: model === "alias" ? "model-fast" : model,
      efforts: ["medium"],
    }),
    facts: () => facts,
  };
  return { facts, lookup };
}

test("profiles follow the session provider, explicit routes do not inherit a decider", () => {
  const { lookup } = fixture();
  const profile = resolveWindowRoutes(session, lookup);
  expect(profile.executor.route.model).toBe("gpt-6-luna");
  expect(profile.decider?.route).toEqual(profile.executor.route);
  const explicit = resolveWindowRoutes(
    { ...session, multiProvider: true, preferences: { executor } },
    lookup,
  );
  expect(explicit.executor.route).toEqual(executor);
  expect(explicit.decider).toBeUndefined();
});

test("no silent provider switch, mixed configuration, unsupported effort or Fast alias", () => {
  const { lookup } = fixture();
  expect(() => resolveWindowRoutes({ ...session, preferences: { executor } }, lookup)).toThrow();
  for (const preferences of [
    { executor, provider: "codex" },
    { decider: executor },
    { executor: { ...executor, effort: "high" } },
    { executor: { ...executor, model: "alias" } },
    { executor, decider: { ...executor, model: "example-Fast" } },
  ])
    expect(() =>
      resolveWindowRoutes({ ...session, multiProvider: true, preferences }, lookup),
    ).toThrow();
});

test("even a same-provider route is checked again for account, quota and vision", () => {
  for (const loss of [
    { vision: false },
    { usable: false },
    { tracked: false },
    { account: "" },
    { account: "another" },
  ]) {
    const { facts, lookup } = fixture();
    const { executor } = resolveWindowRoutes(session, lookup);
    Object.assign(facts, loss);
    expect(executor.validate).toThrow();
  }
});

test("settings saved with a pointer choice or legacy gemini engine still load cleanly", () => {
  expect(windowPreferences.parse({ mode: "drive" })).toEqual({});
  expect(windowPreferences.parse({ provider: "codex", mode: "background" })).toEqual({
    provider: "codex",
  });
  expect(windowPreferences.parse({ engine: "realtime", mode: "drive" })).toEqual({
    engine: "realtime",
  });
  expect(windowPreferences.parse({ engine: "gemini" })).toEqual({ engine: "default" });
});

test("engine is optional on all local role shapes", () => {
  for (const roles of [{ provider: "codex" }, { executor }, { executor, decider: executor }, {}]) {
    expect(windowPreferences.safeParse(roles).success).toBeTrue();
    for (const engine of ["default", "realtime"] as const)
      expect(windowPreferences.parse({ ...roles, engine }).engine).toBe(engine);
  }
  expect(windowPreferences.safeParse({ engine: "invalid" }).success).toBeFalse();
});

test("default engine reports the pinned executor and fails closed on quota loss", () => {
  const { lookup, facts } = fixture();
  expect(resolveWindowEngine(session, lookup)).toMatchObject({
    engine: "default",
    usable: true,
    executor: { model: "gpt-6-luna" },
  });
  facts.tracked = false;
  expect(resolveWindowEngine(session, lookup).usable).toBeFalse();
});

test("confirmWindowQuota only reads providers that are signed in, allowed, visual and untracked", async () => {
  const { lookup, facts } = fixture();
  expect(unconfirmedWindowQuotaProviders(session, lookup)).toEqual([]);

  facts.tracked = false;
  expect(unconfirmedWindowQuotaProviders(session, lookup)).toEqual(["codex"]);
  expect(
    unconfirmedWindowQuotaProviders({ ...session, preferences: { engine: "realtime" } }, lookup),
  ).toEqual([]);
  expect(
    unconfirmedWindowQuotaProviders({ ...session, preferences: { executor } }, lookup),
  ).toEqual([]);
  expect(
    unconfirmedWindowQuotaProviders(
      { ...session, multiProvider: true, preferences: { executor } },
      lookup,
    ),
  ).toEqual(["opencode-go"]);

  const confirmed: string[] = [];
  await confirmWindowQuota(session, undefined, lookup, async (provider) => {
    confirmed.push(provider);
    facts.tracked = true;
  });
  expect(confirmed).toEqual(["codex"]);
  expect(resolveWindowEngine(session, lookup).usable).toBeTrue();

  facts.tracked = false;
  facts.account = "";
  expect(unconfirmedWindowQuotaProviders(session, lookup)).toEqual([]);
});

describe("realtime engine", () => {
  const realtime = { ...session, preferences: { engine: "realtime" } } as const;

  test("opens only with a ChatGPT sign-in for Codex", () => {
    const { lookup } = fixture();
    expect(resolveWindowEngine(realtime, lookup, () => false)).toMatchObject({
      engine: "realtime",
      usable: false,
      reason: "Sign in to Codex with ChatGPT, not an API key",
    });
    expect(resolveWindowEngine(realtime, lookup, () => true)).toEqual({
      engine: "realtime",
      executor: { provider: "codex", model: "sd-fast" },
      usable: true,
    });
  });

  test("from another provider it needs permission to switch providers", () => {
    const { lookup } = fixture();
    const elsewhere = { ...realtime, provider: "anthropic" } as const;
    expect(resolveWindowEngine(elsewhere, lookup, () => true).reason).toBe(
      "Multiple providers are off",
    );
    expect(
      resolveWindowEngine({ ...elsewhere, multiProvider: true }, lookup, () => true).usable,
    ).toBeTrue();
  });

  test("routes a task to the realtime engine, even from settings saved with a pointer choice", () => {
    const { lookup } = fixture();
    const routes = resolveWindowRoutes(
      { ...session, preferences: { engine: "realtime", mode: "drive" } },
      lookup,
      () => true,
    );
    expect(routes.engine).toBe("realtime");
    expect(routes.executor.route).toEqual({ provider: "codex", model: "sd-fast" });
    expect(routes.decider).toBeUndefined();
  });

  test("a task refuses to start, and a running one stops, once the ChatGPT sign-in is gone", () => {
    const { lookup } = fixture();
    let signedIn = false;
    expect(() => resolveWindowRoutes(realtime, lookup, () => signedIn)).toThrow("ChatGPT");
    signedIn = true;
    const routes = resolveWindowRoutes(realtime, lookup, () => signedIn);
    routes.executor.validate();
    signedIn = false;
    expect(() => routes.executor.validate()).toThrow("route changed");
  });

  test("session models routes do not name an engine", () => {
    const { lookup } = fixture();
    expect(resolveWindowRoutes(session, lookup).engine).toBeUndefined();
  });
});

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { currentConfig as currentOpenAiConfig } from "@/engine/providers/openai/auth.ts";
import { stream as openAiStream } from "@/engine/providers/openai/stream.ts";
import { DEFAULT_CONFIG, loadConfigSync, saveConfig } from "@/kernel/config/config.ts";
import * as hooks from "@/kernel/hooks/handler.ts";
import * as browser from "@/kernel/std/browser.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { loadFor, saveFor } from "@/kernel/storage/credentials.ts";
import { Broker } from "@/store/app-store/broker.ts";
import * as terminal from "@/terminal-runtime";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { createOpenAiCustomActions } from "../actions.ts";
import {
  handleLoginFormKey,
  handleLoginOAuthKey,
  type LoginAuthenticationDeps,
} from "../authentication.ts";
import {
  formPhase,
  type LoginFlowRef,
  type Phase,
  startOAuthPkce,
  startOAuthRedirect,
} from "../flow.ts";

let root: string;
let previousConfig: string | undefined;
let broker: Broker;
const config = {
  ...DEFAULT_CONFIG,
  defaultProvider: "xai" as const,
  defaultModel: "fictional-current",
};
const row = { id: "deepseek" as const, label: "Fictional service", hint: "", signedIn: false };
const enter: KeyEventData = {
  kind: "key",
  name: "return",
  sequence: "",
  raw: "",
  fn: false,
  ctrl: false,
  meta: false,
  shift: false,
  option: false,
  super: false,
  isPasted: false,
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "fictional-login-route-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  registerAllProviders();
  await saveConfig({
    ...config,
    hooks: { preModelSwitch: [{ matcher: "*", command: "fictional-hook" }] },
  });
  broker = new Broker(
    {
      provider: "xai",
      model: "fictional-current",
      effort: null,
      fastMode: false,
      permissionMode: "default",
      multiProvider: false,
    },
    {
      findModel: (route) => route,
      effortLevelsForModel: () => [],
      defaultEffortForModel: () => null,
      defaultModelForProvider: () => "fictional-default",
    },
  );
});

afterEach(() => {
  broker.release();
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

function guard(blocked: boolean) {
  return spyOn(hooks, "fireConfiguredHooks").mockImplementation(async (_config, event) =>
    event === "preModelSwitch" && blocked
      ? [{ kind: "non_zero_exit", code: 2, stdout: "", stderr: "Fictional route guard" }]
      : [],
  );
}

function authDeps(setPhase: (phase: Phase) => void, close: () => void): LoginAuthenticationDeps {
  return {
    actions: createOpenAiCustomActions({
      setPhase,
      close,
      broker,
      config,
      onConfigChange: () => {},
    }),
    broker,
    getConfig: () => config,
    setConfig: () => {},
    isCancelled: () => false,
    currentPhase: () => ({ kind: "list" }),
    setPhase,
    close,
    tryClose: close,
    flowRef: { current: null, generation: 0 },
    validationResolveRef: { current: null },
    selectionResolveRef: { current: null },
    applyText: () => {},
  };
}

async function expectNextRequest(origin: string, apiKey: string): Promise<void> {
  const received: Array<{ origin: string; authorization: string | null }> = [];
  const capture = Object.assign(
    async (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      const url = input instanceof Request ? input.url : String(input);
      received.push({
        origin: new URL(url).origin,
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return new Response("data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  const fetch = spyOn(globalThis, "fetch").mockImplementation(capture);
  const ctx: RequestContext = {
    provider: "openai",
    model: "fictional-current",
    effort: null,
    permissionMode: "default",
    sessionId: "fictional-request",
    cwd: root,
  };
  try {
    for await (const _chunk of openAiStream(
      ctx,
      { chat: { model: ctx.model, messages: [] } },
      new AbortController().signal,
    )) {
    }
    expect(received).toEqual([{ origin, authorization: `Bearer ${apiKey}` }]);
  } finally {
    fetch.mockRestore();
  }
}

function checkRoute(blocked: boolean) {
  expect(broker.read().provider).toBe(blocked ? "xai" : "deepseek");
  expect(loadConfigSync().defaultModel).toBe(blocked ? "fictional-current" : broker.read().model);
}

test.each([
  false,
  true,
])("API key saves successfully with route blocked=%s and Enter remains usable", async (blocked) => {
  const fire = guard(blocked);
  let resolveDone = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  let closed = false;
  const phases: Phase[] = [];
  const deps = authDeps(
    (phase) => {
      phases.push(phase);
      if (phase.kind === "form" && (phase.status === "ok" || phase.status === "fail"))
        resolveDone();
    },
    () => {
      closed = true;
      resolveDone();
    },
  );
  const deepseekForm = getProviderConfig("deepseek")?.beginLogin;
  if (deepseekForm?.kind !== "form" || !deepseekForm.forms[0]) throw new Error("no DeepSeek form");
  const phase: Phase = {
    ...formPhase(
      { id: "deepseek", label: "DeepSeek - API Key", hint: "", signedIn: false },
      deepseekForm.forms[0],
    ),
    values: { apiKey: "fictional-api-key" },
  };
  try {
    handleLoginFormKey(phase, enter, deps);
    await done;
    expect(await loadFor("deepseek")).toEqual({ apiKey: "fictional-api-key" });
    expect(phases.some((value) => value.kind === "form" && value.status === "fail")).toBe(false);
    checkRoute(blocked);
    if (blocked) {
      const success = phases.at(-1)!;
      expect(success).toMatchObject({ kind: "form", status: "ok" });
      expect("message" in success && success.message).toContain(
        "Sign-in succeeded. Model stayed on fictional-current; blocked by hook",
      );
      expect(closed).toBe(false);
      handleLoginFormKey(success, enter, deps);
      expect(fire).toHaveBeenCalledTimes(1);
    }
    expect(closed).toBe(true);
  } finally {
    fire.mockRestore();
  }
});

test.each([
  "pkce",
  "redirect",
] as const)("%s OAuth remains a successful dismissible sign-in after a blocked or allowed route", async (kind) => {
  const open = spyOn(browser, "openBrowser").mockResolvedValue();
  const notify = spyOn(terminal, "sendNotification").mockResolvedValue();
  try {
    for (const blocked of [true, false]) {
      const fire = guard(blocked);
      let resolveDone = () => {};
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const phases: Phase[] = [];
      const setPhase = (phase: Phase) => {
        phases.push(phase);
        if (phase.kind === "oauth" && (phase.status === "ok" || phase.status === "fail"))
          resolveDone();
      };
      const login = async () => {
        await saveFor("deepseek", { apiKey: "fictional-oauth-key" });
      };
      const flowRef: LoginFlowRef = { current: null, generation: 0 };
      try {
        if (kind === "redirect") startOAuthRedirect(row, login, setPhase, broker, config);
        else
          startOAuthPkce({
            provider: row,
            begin: async () => ({ url: "https://example.test/authorize", result: login() }),
            setPhase,
            flowRef,
            validationResolveRef: { current: null },
            broker,
            config,
          });
        await done;
        expect(phases.some((phase) => phase.kind === "oauth" && phase.status === "fail")).toBe(
          false,
        );
        expect(await loadFor("deepseek")).toEqual({ apiKey: "fictional-oauth-key" });
        checkRoute(blocked);
        const success = phases.at(-1)!;
        expect(success).toMatchObject({ kind: "oauth", status: "ok" });
        if (blocked)
          expect("message" in success && success.message).toContain(
            "Model stayed on fictional-current; blocked by hook",
          );
        let closed = false;
        handleLoginOAuthKey(
          success,
          enter,
          authDeps(setPhase, () => {
            closed = true;
          }),
        );
        expect(closed).toBe(true);
      } finally {
        fire.mockRestore();
      }
    }
  } finally {
    open.mockRestore();
    notify.mockRestore();
  }
});

test("custom provider key-only update skips hooks and sends the new key only to its unchanged host", async () => {
  const original = {
    apiKey: "fictional-old-key",
    baseUrl: "https://old.example.test/v1",
    model: "fictional-current",
    contextWindow: 12000,
    outputTokenLimit: 1000,
  };
  await saveFor("openai", original);
  broker.dispatch({ kind: "set_route", route: { provider: "openai", model: original.model } });
  const before = broker.read();
  const fire = guard(true);
  let close = () => {};
  const closed = new Promise<void>((resolve) => {
    close = resolve;
  });
  const phases: Phase[] = [];
  const actions = createOpenAiCustomActions({
    setPhase: (phase) => phases.push(phase),
    close,
    broker,
    config,
    onConfigChange: () => {},
  });
  try {
    actions.saveOpenAiCustomConfig(
      original.baseUrl,
      "fictional-new-key",
      original.model,
      original.contextWindow,
      original.outputTokenLimit,
      "Credential saved",
    );
    await closed;
    expect(fire).not.toHaveBeenCalled();
    expect(broker.read()).toBe(before);
    expect(await loadFor("openai")).toEqual({ ...original, apiKey: "fictional-new-key" });
    expect(phases.at(-1)).toMatchObject({ step: "success", message: "Credential saved" });
    await expectNextRequest("https://old.example.test", "fictional-new-key");
  } finally {
    fire.mockRestore();
  }
});

test("custom provider refused from another route saves the whole sign-in and keeps the route", async () => {
  const original = {
    apiKey: "fictional-old-key",
    baseUrl: "https://old.example.test/v1",
    model: "fictional-current",
    contextWindow: 12000,
    outputTokenLimit: 1000,
  };
  await saveFor("openai", original);
  const before = broker.read();
  const fire = guard(true);
  let close = () => {};
  const closed = new Promise<void>((resolve) => {
    close = resolve;
  });
  const phases: Phase[] = [];
  const actions = createOpenAiCustomActions({
    setPhase: (phase) => phases.push(phase),
    close,
    broker,
    config,
    onConfigChange: () => {},
  });
  try {
    actions.saveOpenAiCustomConfig(
      "https://new.example.test/v1",
      "fictional-new-key",
      "fictional-other",
      24000,
      2000,
      "Sign-in succeeded",
    );
    await closed;
    expect(fire).toHaveBeenCalledTimes(1);
    expect(broker.read()).toBe(before);
    expect(loadConfigSync().defaultProvider).toBe("xai");
    expect(await loadFor("openai")).toEqual({
      apiKey: "fictional-new-key",
      baseUrl: "https://new.example.test/v1",
      model: "fictional-other",
      contextWindow: 24000,
      outputTokenLimit: 2000,
    });
    const success = phases.at(-1)!;
    expect(success).toMatchObject({ kind: "custom", step: "success" });
    expect("message" in success && success.message).not.toContain("nothing was saved");
  } finally {
    fire.mockRestore();
  }
});

test.each([
  false,
  true,
])("custom provider checks before writes, retains live settings on block=%s and closes successfully", async (blocked) => {
  const original = {
    apiKey: "fictional-old-key",
    baseUrl: "https://old.example.test/v1",
    model: "fictional-current",
    contextWindow: 12000,
    outputTokenLimit: 1000,
  };
  await saveFor("openai", original);
  broker.dispatch({ kind: "set_route", route: { provider: "openai", model: "fictional-current" } });
  await saveConfig({ ...loadConfigSync(), defaultProvider: "openai" });
  let keyDuringHook: string | undefined;
  const fire = spyOn(hooks, "fireConfiguredHooks").mockImplementation(async () => {
    const stored = await loadFor("openai");
    expect(stored).toEqual(original);
    keyDuringHook = stored?.apiKey;
    return blocked
      ? [{ kind: "non_zero_exit", code: 2, stdout: "", stderr: "Fictional route guard" }]
      : [];
  });
  const phases: Phase[] = [];
  let close = () => {};
  const closed = new Promise<void>((resolve) => {
    close = resolve;
  });
  const actions = createOpenAiCustomActions({
    setPhase: (phase) => phases.push(phase),
    close,
    broker,
    config: { ...config, defaultProvider: "openai" },
    onConfigChange: () => {},
  });
  try {
    // Same model name, changed endpoint and limits: still needs an approval before persistence.
    actions.saveOpenAiCustomConfig(
      "https://new.example.test/v1",
      "fictional-new-key",
      "fictional-current",
      24000,
      2000,
      "Sign-in succeeded",
    );
    await closed;
    expect(keyDuringHook).toBe("fictional-old-key");
    expect(fire).toHaveBeenCalledTimes(1);
    expect(phases.at(-1)).toMatchObject({ kind: "custom", step: "success" });
    expect(phases.some((phase) => phase.kind === "custom" && phase.step === "test_failed")).toBe(
      false,
    );
    const stored = await loadFor("openai");
    expect(stored).toEqual(
      blocked
        ? original
        : {
            apiKey: "fictional-new-key",
            baseUrl: "https://new.example.test/v1",
            model: "fictional-current",
            contextWindow: 24000,
            outputTokenLimit: 2000,
          },
    );
    expect((await currentOpenAiConfig()).baseUrl).toBe(
      blocked ? original.baseUrl : "https://new.example.test/v1",
    );
    const success = phases.at(-1)!;
    if (blocked) {
      expect("message" in success && success.message).toContain(
        "nothing was saved, including the new key",
      );
    }
    await expectNextRequest(
      blocked ? "https://old.example.test" : "https://new.example.test",
      blocked ? "fictional-old-key" : "fictional-new-key",
    );
  } finally {
    fire.mockRestore();
  }
});

import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findModel } from "@/engine/model/catalog.ts";
import { type CustomEndpointConfig, saveCustomConfig } from "@/engine/providers/openai/setup.ts";
import { DEFAULT_CONFIG, loadConfigSync, saveConfig } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { loadFor, saveFor } from "@/kernel/storage/credentials.ts";

let root: string;
let previousConfig: string | undefined;
const original: CustomEndpointConfig = {
  apiKey: "fixture-old-key",
  baseUrl: "http://127.0.0.1:1/v1",
  model: "fixture-retained",
  contextWindow: 16000,
  outputTokenLimit: 1000,
};
const entered: CustomEndpointConfig = {
  ...original,
  apiKey: "fixture-new-key",
  model: "fixture-selected",
  contextWindow: 32000,
  outputTokenLimit: 2000,
};
const config = {
  ...DEFAULT_CONFIG,
  defaultProvider: "xai" as const,
  defaultModel: "fixture-current",
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "endpoint-save-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  await saveConfig(config);
  await saveFor("openai", original);
});

afterEach(() => {
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

test("a key-only update on the live route skips approval, registration and activation", async () => {
  const approve = mock(async () => "Fixture refusal");
  const activate = mock(() => {});
  const notice = await saveCustomConfig(
    { ...original, apiKey: entered.apiKey },
    { config, routing: { currentProvider: () => "openai", approve, activate } },
  );
  expect(notice).toBeUndefined();
  expect(approve).not.toHaveBeenCalled();
  expect(activate).not.toHaveBeenCalled();
  expect(await loadFor("openai")).toEqual({ ...original, apiKey: entered.apiKey });
  expect(loadConfigSync().defaultModel).toBe(config.defaultModel);
});

test.each([
  false,
  true,
])("a live route refusal retains the endpoint settings with endpointChanged=%s", async (endpointChanged) => {
  const credentials = {
    ...entered,
    baseUrl: endpointChanged ? "http://127.0.0.1:2/v1" : original.baseUrl,
  };
  const activate = mock(() => {});
  const approve = mock(async (_model: string, changed: boolean) => {
    expect(changed).toBe(true);
    expect(await loadFor("openai")).toEqual(original);
    return "Fixture route refusal";
  });
  const notice = await saveCustomConfig(credentials, {
    config,
    routing: { currentProvider: () => "openai", approve, activate },
  });
  expect(approve).toHaveBeenCalledTimes(1);
  expect(activate).not.toHaveBeenCalled();
  expect(await loadFor("openai")).toEqual(
    endpointChanged ? original : { ...original, apiKey: entered.apiKey },
  );
  expect(notice).toContain(
    endpointChanged ? "nothing was saved, including the new key" : "Fixture route refusal",
  );
  expect(loadConfigSync().defaultModel).toBe(config.defaultModel);
});

test("a refusal from another route saves and registers the endpoint without changing the route", async () => {
  const activate = mock(() => {});
  const approve = mock(async (_model: string, changed: boolean) => {
    expect(changed).toBe(false);
    return "Fixture route refusal";
  });
  expect(
    await saveCustomConfig(entered, {
      config,
      routing: { currentProvider: () => "xai", approve, activate },
    }),
  ).toBe("Fixture route refusal");
  expect(await loadFor("openai")).toEqual(entered);
  expect(findModel({ provider: "openai", model: entered.model })?.contextWindow).toBe(32000);
  expect(activate).not.toHaveBeenCalled();
  expect(loadConfigSync().defaultModel).toBe(config.defaultModel);
});

test("an approved configuration saves once before activating and persisting the default route", async () => {
  const approve = mock(async () => {
    expect(await loadFor("openai")).toEqual(original);
    return undefined;
  });
  const activate = mock((model: string) => {
    expect(model).toBe(entered.model);
  });
  const onConfigChange = mock(() => {});
  expect(
    await saveCustomConfig(entered, {
      config,
      onConfigChange,
      routing: { currentProvider: () => "openai", approve, activate },
    }),
  ).toBeUndefined();
  expect(approve).toHaveBeenCalledTimes(1);
  expect(activate).toHaveBeenCalledTimes(1);
  expect(onConfigChange).toHaveBeenCalledTimes(1);
  expect(await loadFor("openai")).toEqual(entered);
  expect(loadConfigSync()).toMatchObject({
    defaultProvider: "openai",
    defaultModel: entered.model,
  });
});

test("a sessionless sign-in saves its complete endpoint and default route", async () => {
  await saveCustomConfig(entered, { config });
  expect(await loadFor("openai")).toEqual(entered);
  expect(loadConfigSync()).toMatchObject({
    defaultProvider: "openai",
    defaultModel: entered.model,
  });
});

test("cancellation while approval is pending prevents credential and route writes", async () => {
  const controller = new AbortController();
  const activate = mock(() => {});
  await expect(
    saveCustomConfig(entered, {
      config,
      signal: controller.signal,
      routing: {
        currentProvider: () => "openai",
        approve: async () => {
          controller.abort();
          return undefined;
        },
        activate,
      },
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(await loadFor("openai")).toEqual(original);
  expect(activate).not.toHaveBeenCalled();
  expect(loadConfigSync().defaultModel).toBe(config.defaultModel);
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignInFieldError, signInFormValues } from "@/engine/accounts/login.ts";
import type { SelectionHandler, SignInChoice } from "@/engine/contract/login.ts";
import { findModel } from "@/engine/model/catalog.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { customEndpointForm } from "@/engine/providers/openai/sign-in.ts";
import { DEFAULT_CONFIG, loadConfigSync, saveConfig } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { loadFor, saveFor } from "@/kernel/storage/credentials.ts";
import { type EndpointScript, startCustomEndpointFixture } from "./endpoint-fixture.ts";

let root: string;
let previousConfig: string | undefined;
const endpoints: ReturnType<typeof startCustomEndpointFixture>[] = [];
const apiKey = "fixture-key-0000";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "endpoint-form-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  registerAllProviders();
});

afterEach(() => {
  for (const endpoint of endpoints.splice(0)) endpoint.stop();
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

function endpoint(script: EndpointScript = {}) {
  const fixture = startCustomEndpointFixture(script);
  endpoints.push(fixture);
  return fixture;
}

function begin(
  values: Record<string, string>,
  options: { controller?: AbortController; onSelection?: SelectionHandler } = {},
) {
  const parsed = signInFormValues(customEndpointForm, values);
  if (parsed instanceof SignInFieldError) throw parsed;
  return customEndpointForm.begin(parsed, {
    signal: options.controller?.signal ?? new AbortController().signal,
    onSelection:
      options.onSelection ??
      (async () => {
        throw new Error("Unexpected choice");
      }),
  });
}

test("discovers model choices and stores the selected model without a key or default route change", async () => {
  await saveConfig({ ...DEFAULT_CONFIG, defaultProvider: "xai", defaultModel: "fixture-current" });
  const previous = loadConfigSync();
  const fixture = endpoint({
    models: [
      { id: "fixture-first", context_window: 16000 },
      { id: "fixture-second", context_window: 64000 },
    ],
  });
  const offered: (readonly SignInChoice[])[] = [];
  const handle = await begin(
    { baseUrl: fixture.url },
    {
      onSelection: async (_message, choices) => {
        offered.push(choices);
        return choices[1]!;
      },
    },
  );
  expect(handle.url).toBeUndefined();
  await handle.result;
  expect(
    offered[0]?.map(({ label, description, fields }) => ({ label, description, fields })),
  ).toEqual([
    { label: "fixture-first", description: "16K context", fields: { model: "fixture-first" } },
    { label: "fixture-second", description: "64K context", fields: { model: "fixture-second" } },
  ]);
  expect(await loadFor("openai")).toEqual({
    apiKey: "",
    baseUrl: fixture.url,
    model: "fixture-second",
    contextWindow: 64000,
  });
  expect(fixture.requests.at(-1)).toMatchObject({
    authorization: null,
    body: { model: "fixture-second", max_tokens: 64, stream: false },
  });
  expect(findModel({ provider: "openai", model: "fixture-second" })?.contextWindow).toBe(64000);
  expect(loadConfigSync()).toEqual(previous);
});

test("a typed model and limits skip discovery and send the optional key only to the endpoint", async () => {
  const fixture = endpoint();
  const handle = await begin({
    baseUrl: fixture.url,
    apiKey,
    model: "fixture-typed",
    contextWindow: "48000",
    outputTokenLimit: "2000",
  });
  await handle.result;
  expect(fixture.requests).toHaveLength(1);
  expect(fixture.requests[0]).toMatchObject({
    method: "POST",
    authorization: `Bearer ${apiKey}`,
    body: { model: "fixture-typed", max_tokens: 2000 },
  });
  expect(await loadFor("openai")).toEqual({
    baseUrl: fixture.url,
    apiKey,
    model: "fixture-typed",
    contextWindow: 48000,
    outputTokenLimit: 2000,
  });
});

test("a typed model can take its missing context window from discovery", async () => {
  const fixture = endpoint();
  const handle = await begin({ baseUrl: fixture.url, model: "fixture-model" });
  await handle.result;
  expect((await loadFor("openai"))?.contextWindow).toBe(32000);
});

test.each([
  { discoveryStatus: 503, error: "Fixture discovery refused" },
  { models: [] },
])("missing model is refused by field when discovery cannot supply choices: %j", async (script) => {
  const fixture = endpoint(script);
  await expect(begin({ baseUrl: fixture.url })).rejects.toMatchObject({
    fieldId: "model",
    message: expect.stringContaining("Type a model id manually."),
  });
  expect(await loadFor("openai")).toBeNull();
  expect(fixture.requests.every((request) => request.method === "GET")).toBe(true);
});

test("a discovery failure names the address once", async () => {
  const fixture = endpoint({ discoveryStatus: 503, error: "Fixture discovery refused" });
  const refusal = await begin({ baseUrl: fixture.url }).then(
    () => null,
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(SignInFieldError);
  const message = (refusal as SignInFieldError).message;
  expect(message).toStartWith(`Could not fetch models from ${fixture.url}`);
  expect(message.split(fixture.url)).toHaveLength(2);
});

test("discovery errors never echo the key", async () => {
  const fixture = endpoint({ discoveryStatus: 401, error: `Fixture rejected ${apiKey}` });
  try {
    await begin({ baseUrl: fixture.url, apiKey });
    throw new Error("Expected field refusal");
  } catch (error) {
    expect(error).toBeInstanceOf(SignInFieldError);
    expect(String(error)).not.toContain(apiKey);
    expect(String(error)).toContain("[redacted]");
  }
});

test("a typed model without discovered context is refused by the context window field", async () => {
  const fixture = endpoint({ models: [{ id: "fixture-model" }] });
  await expect(begin({ baseUrl: fixture.url, model: "fixture-model" })).rejects.toMatchObject({
    fieldId: "contextWindow",
    message: "context window is required",
  });
  expect(await loadFor("openai")).toBeNull();
});

test("a model choice without context refuses validation before the endpoint is tested", async () => {
  const fixture = endpoint({ models: [{ id: "fixture-model" }] });
  const handle = await begin(
    { baseUrl: fixture.url },
    { onSelection: async (_message, choices) => choices[0]! },
  );
  await expect(handle.result).rejects.toMatchObject({ fieldId: "contextWindow" });
  expect(fixture.requests.every((request) => request.method === "GET")).toBe(true);
  expect(await loadFor("openai")).toBeNull();
});

test.each([
  "save",
  "stop",
])("a failed test offers save anyway or stop and obeys %s", async (action) => {
  const fixture = endpoint({ testStatus: 400, error: `Fixture rejected ${apiKey}` });
  const prompts: string[] = [];
  const handle = await begin(
    { baseUrl: fixture.url, apiKey, model: "fixture-typed", contextWindow: "32000" },
    {
      onSelection: async (message, choices) => {
        prompts.push(message);
        expect(choices).toEqual([
          { label: "Save anyway", fields: { action: "save" } },
          { label: "Stop", fields: { action: "stop" } },
        ]);
        return choices.find((choice) => choice.fields.action === action)!;
      },
    },
  );
  if (action === "save") {
    await handle.result;
    expect((await loadFor("openai"))?.model).toBe("fixture-typed");
  } else {
    await expect(handle.result).rejects.toMatchObject({ name: "AbortError" });
    expect(await loadFor("openai")).toBeNull();
  }
  expect(prompts[0]).toContain("Test request failed: HTTP 400");
  expect(prompts[0]).not.toContain(apiKey);
});

test("stored defaults contain only the non-secret endpoint settings", async () => {
  const fixture = endpoint();
  expect(await customEndpointForm.defaults?.()).toEqual({});
  await saveFor("openai", {
    baseUrl: fixture.url,
    apiKey,
    model: "fixture-model",
    contextWindow: 32000,
    outputTokenLimit: 2000,
  });
  const defaults = await customEndpointForm.defaults?.();
  expect(defaults).toEqual({
    baseUrl: fixture.url,
    model: "fixture-model",
    contextWindow: "32000",
    outputTokenLimit: "2000",
  });
  expect(JSON.stringify(defaults)).not.toContain(apiKey);
  expect(customEndpointForm.fields.find((field) => field.id === "apiKey")).toEqual({
    id: "apiKey",
    label: "API key",
    secret: true,
    optional: true,
    description:
      "Leave empty for an endpoint without a key, or to keep the key stored for this address.",
  });
});

test.each([
  "http://fixture-user@127.0.0.1:1/v1",
  "http://:fixture-url-secret@127.0.0.1:1/v1",
  "http://fixture-user:fixture-url-secret@127.0.0.1:1/v1",
])("omits a stored URL with embedded credentials from defaults: %s", async (baseUrl) => {
  const credentials = {
    baseUrl,
    apiKey,
    model: "fixture-model",
    contextWindow: 32000,
    outputTokenLimit: 2000,
  };
  await saveFor("openai", credentials);
  expect(await customEndpointForm.defaults?.()).toEqual({
    model: "fixture-model",
    contextWindow: "32000",
    outputTokenLimit: "2000",
  });
  expect(await loadFor("openai")).toEqual(credentials);
});

test.each([
  "discovery",
  "test",
])("cancellation during %s aborts the request and stores nothing", async (phase) => {
  const fixture = endpoint({ holdDiscovery: phase === "discovery", holdTest: phase === "test" });
  const controller = new AbortController();
  const beginning = begin(
    {
      baseUrl: fixture.url,
      ...(phase === "test" ? { model: "fixture-model", contextWindow: "32000" } : {}),
    },
    { controller },
  );
  const result = beginning.then((handle) => handle.result).catch((error: unknown) => error);
  await (phase === "discovery" ? fixture.discovery : fixture.testing);
  controller.abort();
  expect(await result).toMatchObject({ name: "AbortError" });
  expect(await loadFor("openai")).toBeNull();
});

test.each([
  ["baseUrl", "not a URL"],
  ["contextWindow", "-1"],
  ["outputTokenLimit", "invalid"],
])("refuses an invalid %s value by field", (fieldId, value) => {
  const parsed = signInFormValues(customEndpointForm, {
    baseUrl: "http://127.0.0.1:1",
    [fieldId!]: value,
  });
  expect(parsed).toMatchObject({ fieldId });
});

test("an empty key keeps the stored key for the same address", async () => {
  const fixture = endpoint();
  await saveFor("openai", {
    apiKey,
    baseUrl: fixture.url,
    model: "fixture-first",
    contextWindow: 16000,
  });
  const handle = await begin({
    baseUrl: fixture.url,
    model: "fixture-second",
    contextWindow: "64000",
  });
  await handle.result;
  expect(fixture.requests.at(-1)).toMatchObject({ authorization: `Bearer ${apiKey}` });
  expect(await loadFor("openai")).toEqual({
    apiKey,
    baseUrl: fixture.url,
    model: "fixture-second",
    contextWindow: 64000,
  });
});

test("an empty key never sends the stored key to another address", async () => {
  const first = endpoint();
  const second = endpoint();
  await saveFor("openai", {
    apiKey,
    baseUrl: first.url,
    model: "fixture-first",
    contextWindow: 16000,
  });
  const handle = await begin({
    baseUrl: second.url,
    model: "fixture-second",
    contextWindow: "64000",
  });
  await handle.result;
  expect(second.requests.every((request) => request.authorization === null)).toBe(true);
  expect(first.requests).toEqual([]);
  expect(await loadFor("openai")).toMatchObject({ apiKey: "", baseUrl: second.url });
});

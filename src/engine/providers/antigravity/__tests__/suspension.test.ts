import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAccountAccess } from "@/engine/providers/antigravity/access.ts";
import { antigravityStream } from "@/engine/providers/antigravity/stream.ts";
import { translateResponseAntigravity } from "@/engine/providers/antigravity/translate.ts";
import { fetchAntigravityUsage } from "@/engine/providers/antigravity/usage.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import {
  scriptedProvider,
  turnEvents,
  turnHost,
} from "@/engine/queue/runtime/__tests__/turn-fixture.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import * as transport from "@/engine/transport/http1-socket.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { AccountSuspendedError } from "@/kernel/std/types/error-meta.ts";
import type { BrokerState } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";

registerAllProviders();
const original = providers.get("antigravity");
const route: BrokerState = {
  provider: "antigravity",
  model: "gemini-4-carbon",
  effort: "medium",
  permissionMode: "yolo",
  fastMode: false,
  multiProvider: false,
};
const refusal = {
  error: { code: 403, status: "PERMISSION_DENIED", details: [{ reason: "TOS_VIOLATION" }] },
};
let root: string;
let savedDir: string | undefined;
let send: ReturnType<typeof spyOn<typeof transport, "sendSizedRequest">>;

function reply(status: number, data: unknown): transport.Http1Response {
  return {
    status,
    headers: new Map(),
    body: (async function* () {
      yield Buffer.from(JSON.stringify(data));
    })(),
  };
}

beforeEach(async () => {
  registerAllBuiltins();
  savedDir = process.env.OTHERSIDE_CONFIG_DIR;
  root = mkdtempSync(join(tmpdir(), "service-denial-"));
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  await saveFor("antigravity", {
    accessToken: "fixture-only",
    refreshToken: "fixture-only",
    projectId: crypto.randomUUID(),
    expiresAt: Date.now() + 3_600_000,
  });
  send = spyOn(transport, "sendSizedRequest").mockImplementation(async () => reply(403, refusal));
});

afterEach(() => {
  send.mockRestore();
  providers.register(original);
  emitQueue._resetForTests();
  if (savedDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedDir;
  removeScratch(root);
});

test("a turn cancelled while discovering its project stops the in-flight lookup", async () => {
  await saveFor("antigravity", {
    accessToken: "fixture-only",
    refreshToken: "fixture-only",
    expiresAt: Date.now() + 3_600_000,
  });
  const controller = new AbortController();
  send.mockImplementationOnce(async () => {
    controller.abort(new Error("Turn cancelled"));
    return reply(200, {});
  });
  const ctx = { ...route, cwd: root, sessionId: "cancelled" };
  await expect(Array.fromAsync(antigravityStream(ctx, {}, controller.signal))).rejects.toThrow(
    "Turn cancelled",
  );
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[0].abortSignal?.aborted).toBe(true);
});

test("a suspension received during a reply also stops background work", async () => {
  async function* frames() {
    yield Buffer.from(`${JSON.stringify(refusal)}\n\n`);
  }
  await expect(Array.fromAsync(translateResponseAntigravity(frames()))).rejects.toBeInstanceOf(
    AccountSuspendedError,
  );
  await expect(fetchAntigravityUsage()).rejects.toBeInstanceOf(AccountSuspendedError);
  expect(send).not.toHaveBeenCalled();
});

test("an ordinary permission error does not mark the account suspended", async () => {
  send.mockResolvedValueOnce(reply(403, { error: { status: "PERMISSION_DENIED" } }));
  send.mockResolvedValueOnce(reply(200, { groups: [] }));
  await expect(fetchAntigravityUsage()).rejects.toThrow(/HTTP 403/);
  await expect(fetchAntigravityUsage()).resolves.toBeNull();
  expect(send).toHaveBeenCalledTimes(2);
});

test("a suspended account sends no later usage request", async () => {
  const stream = spyOn(transport, "sendChunkedRequest").mockResolvedValue(reply(403, refusal));
  try {
    const ctx = { ...route, cwd: root, sessionId: "denied" };
    await expect(
      Array.fromAsync(antigravityStream(ctx, {}, new AbortController().signal)),
    ).rejects.toBeInstanceOf(AccountSuspendedError);
    await expect(fetchAntigravityUsage()).rejects.toBeInstanceOf(AccountSuspendedError);
    expect(stream).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  } finally {
    stream.mockRestore();
  }
});

test.each([
  "WebSearch",
  "GenerateImage",
])("a suspension in %s ends the turn before the next inference", async (name) => {
  send.mockResolvedValueOnce(
    reply(200, { webSearchModelIds: ["fixture"], imageGenerationModelIds: ["fixture"] }),
  );
  const input = name === "WebSearch" ? { query: "fixture" } : { prompt: "fixture" };
  const script = scriptedProvider([
    [
      { kind: "tool_call_complete", id: "fixture-call", name, input },
      { kind: "message_stop", stop_reason: "tool_calls" },
    ],
    "Unexpected continuation",
  ]);
  providers.register({ ...original, startStreamAttempt: script.provider.startStreamAttempt });
  const host = turnHost(`denied-${name}`, { cwd: root, permissionMode: "yolo" });
  host.deps.broker = { read: () => route, dispatch() {} };
  host.deps.config = {
    ...DEFAULT_CONFIG,
    defaultProvider: route.provider,
    defaultModel: route.model,
    memoryRecall: false,
  };
  await turnEvents(host);
  expect(send).toHaveBeenCalledTimes(2);
  expect(script.calls()).toBe(1);
  await expect(fetchAntigravityUsage()).rejects.toBeInstanceOf(AccountSuspendedError);
  expect(send).toHaveBeenCalledTimes(2);
});

test("a refusal before project discovery belongs only to the sign-in that received it", async () => {
  const expiresAt = Date.now() + 3_600_000;
  await saveFor("antigravity", { accessToken: "first", refreshToken: "first", expiresAt });
  await expect(fetchAntigravityUsage()).rejects.toBeInstanceOf(AccountSuspendedError);
  expect(checkAccountAccess).toThrow(AccountSuspendedError);
  await saveFor("kimi", { apiKey: "unrelated-fixture" });
  expect(checkAccountAccess).toThrow(AccountSuspendedError);
  await saveFor("antigravity", {
    accessToken: "renewed",
    refreshToken: "first",
    expiresAt,
    projectId: crypto.randomUUID(),
  });
  expect(checkAccountAccess).toThrow(AccountSuspendedError);
  await saveFor("antigravity", { accessToken: "second", refreshToken: "second", expiresAt });
  expect(checkAccountAccess).not.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});

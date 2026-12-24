import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeSessionSignIns, openSessionSignIns } from "@/engine/accounts/session-sign-in.ts";
import * as providers from "@/engine/providers/registry.ts";
import { agentAvailability, sessionAvailability } from "@/engine/session/availability/index.ts";
import { ToolSearch } from "@/engine/tools/builtins/mcp/toolsearch.ts";
import { activeDeferredToolNames, clearDeferredAnnouncements } from "@/engine/tools/deferred.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { providerToolDeclarations } from "@/engine/translator/tools.ts";
import { DEFAULT_CONFIG, loadConfigSync, saveConfig } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import { addExtraSignIn } from "@/kernel/storage/extra-sign-ins.ts";

const SESSION = "image-discovery";
const IMAGE = "GenerateImage";
let previousConfig: string | undefined;
let ctx: RequestContext;

beforeAll(registerAllBuiltins);

beforeEach(async () => {
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  ctx = {
    provider: "anthropic",
    model: "claude-opus-5-5",
    sessionId: SESSION,
    cwd: mkdtempSync(join(tmpdir(), "image-discovery-")),
    effort: null,
    permissionMode: "default",
  };
  process.env.OTHERSIDE_CONFIG_DIR = ctx.cwd;
  clearDeferredAnnouncements();
  await saveFor("anthropic", { apiKey: "fixture-key" });
});

afterEach(() => {
  closeSessionSignIns(SESSION);
  clearDeferredAnnouncements();
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(ctx.cwd);
});

async function selectExtraGenerator(): Promise<void> {
  const id = await addExtraSignIn("codex", () => ({
    kind: "oauth",
    addedAt: "2026-01-01T00:00:00.000Z",
    account: "fixture-account",
    install: { installationId: crypto.randomUUID(), windowId: crypto.randomUUID() },
    credential: {
      accountId: "fixture-account",
      accessToken: "fixture-access",
      refreshToken: "fixture-refresh",
      expiresAt: Date.now() + 3_600_000,
    },
  }));
  openSessionSignIns(SESSION, { codex: id });
  await saveConfig({ ...DEFAULT_CONFIG, jobs: { imageGeneration: [`codex:${id}`] } });
}

function declaredNames(config = loadConfigSync()): string[] {
  return providerToolDeclarations(providers.get(ctx.provider), config, ctx).map(
    (tool) => tool.name,
  );
}

async function selectImage(scope: RequestContext) {
  const call = { id: "search", name: "ToolSearch", input: { query: `select:${IMAGE}` } };
  return (await ToolSearch.run(call, scope)).content;
}

test("an Anthropic-only session neither advertises nor loads a generator", async () => {
  const names = declaredNames();
  expect(names).not.toContain(IMAGE);
  const deferred = sessionAvailability(ctx, names).tools?.builtin;
  expect(deferred).toContain("WebFetch");
  expect(deferred).not.toContain(IMAGE);
  expect(await selectImage(ctx)).toBe("No matching deferred tools found");
});

test("the provider's catalog exclusions still apply to the deferred list", () => {
  const route = { ...ctx, provider: "xai" as const, model: "grok-4.7" };
  const deferred = sessionAvailability(route, ["ToolSearch"]).tools?.builtin;
  expect(deferred).toContain("WebFetch");
  expect(deferred).not.toContain("WebSearch");
});

test("selecting an immediately declared generator never makes it deferred", async () => {
  await selectExtraGenerator();
  const names = declaredNames();
  expect(names).toContain(IMAGE);
  expect(sessionAvailability(ctx, names).tools?.builtin).not.toContain(IMAGE);
  expect(await selectImage({ ...ctx, declaredToolNames: new Set(names) })).toEqual([
    { type: "tool_reference", tool_name: IMAGE },
  ]);
  expect(activeDeferredToolNames()).not.toContain(IMAGE);
});

test("a fresh agent can load the generator of the chosen extra sign-in, whatever its session", async () => {
  await selectExtraGenerator();
  const agent = { ...ctx, agentOwnerId: "worker", forkAllowSet: null };
  const deferred = (scope: RequestContext, declared = ["ToolSearch"]) =>
    agentAvailability(scope, declared, new Set()).tools?.builtin;
  expect(deferred(agent, ["ToolSearch", IMAGE])).not.toContain(IMAGE);
  expect(deferred({ ...agent, sessionId: "other" })).toContain(IMAGE);
  expect(deferred({ ...agent, forkAllowSet: new Set(["Read"]) })).not.toContain(IMAGE);
  expect(deferred(agent)).toContain(IMAGE);
  expect(await selectImage(agent)).toEqual([{ type: "tool_reference", tool_name: IMAGE }]);
  expect(activeDeferredToolNames(agent.agentOwnerId)).toContain(IMAGE);
  expect(deferred(agent, ["ToolSearch", IMAGE])).toContain(IMAGE);
});

test("the turn's Off setting wins over a generator enabled on disk", async () => {
  await selectExtraGenerator();
  const names = declaredNames({ ...DEFAULT_CONFIG, jobs: { imageGeneration: [] } });
  expect(names).not.toContain(IMAGE);
  expect(sessionAvailability(ctx, names).tools?.builtin).not.toContain(IMAGE);
  expect(await selectImage({ ...ctx, declaredToolNames: new Set(names) })).toBe(
    "No matching deferred tools found",
  );
});

test("Off hides the generator even with a selected extra sign-in", async () => {
  await selectExtraGenerator();
  await saveConfig({ ...DEFAULT_CONFIG, jobs: { imageGeneration: [] } });
  const names = declaredNames();
  expect(names).not.toContain(IMAGE);
  expect(sessionAvailability(ctx, names).tools?.builtin).not.toContain(IMAGE);
  expect(await selectImage(ctx)).toBe("No matching deferred tools found");
});

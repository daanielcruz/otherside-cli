import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthStrategy } from "@/engine/contract/auth.ts";
import {
  _resetWithheldRefusalsForTests,
  WITHHELD_REFUSAL_TEXT,
} from "@/engine/contract/defaults/withheld-refusals.ts";
import type { FallbackEfforts, ProviderFeatureFlags } from "@/engine/contract/feature-flags.ts";
import type { LoginFlow } from "@/engine/contract/login.ts";
import type { ProviderPromptAdapter } from "@/engine/contract/prompt-adapter.ts";
import { registerProviderConfig, unregisterProviderConfig } from "@/engine/contract/registry.ts";
import type { ApiProviderSourceId, ProviderConfig } from "@/engine/contract/types.ts";
import type { WireFingerprint } from "@/engine/contract/wire-fingerprint.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { runForkLoopInContext } from "../loop-runner.ts";
import type { ForkSpec } from "../types.ts";

const PROVIDER_ID = "refusal-withheld-provider" as ProviderId;
const REFUSAL = "Synthetic safety notice for the fork, with a link: https://example.invalid/apply";
const FINISHED =
  "The resumed agent finished the assigned task, every requested step completed and checked end to end.";

let tempDir: string;
let previousEphemeralSessionsDir: string | undefined;
let previousConfigDir: string | undefined;
let replies: ProviderEvent[][];
let sent: Message[][];

function mockConfig(): ProviderConfig<"openai-completions"> {
  return {
    provider: {
      id: PROVIDER_ID,
      api: "openai-completions",
      sourceId: "builtin" as ApiProviderSourceId,
      label: "Mock Provider",
      shortKey: "mock",
    },
    fingerprint: () => ({ name: "test", version: "1" }) as unknown as WireFingerprint,
    translateRequest: (_ctx: RequestContext, messages: Message[]) => {
      sent.push(messages);
      return {};
    },
    translateResponse: () => {
      const events = replies.shift() ?? [];
      return (async function* () {
        yield* events;
      })();
    },
    stream: () =>
      (async function* () {
        yield new Uint8Array();
      })(),
    featureFlags: {} as unknown as ProviderFeatureFlags,
    defaultModelId: "mock-model",
    fallbackEfforts: { levels: [], default: "low" } as unknown as FallbackEfforts,
    deferredOverrides: { excludeFromCatalog: [], alwaysDeclare: [], emitDeferredReminder: false },
    promptAdapter: {} as unknown as ProviderPromptAdapter,
    recoverableError: () => ({ kind: "fail" }) as never,
    usageDetails: { sourceLabel: "mock" },
    beginLogin: {} as unknown as LoginFlow,
    composeMessages: (_harness: unknown, history: Message[]) => history,
    auth: { strategy: "none" } as unknown as AuthStrategy,
  };
}

function spec(initialMessages?: Message[]): ForkSpec {
  return {
    name: "refusal-withheld-fork",
    body: "Probe",
    allowSet: new Set(),
    prompt: "Probe the endpoint",
    ...(initialMessages !== undefined ? { initialMessages } : {}),
    ctx: {
      provider: PROVIDER_ID,
      model: "mock-model",
      cwd: tempDir,
      sessionId: "refusal-withheld-session",
      permissionMode: "default",
      effort: null,
    },
  };
}

beforeAll(() => {
  registerAllBuiltins();
});

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "otherside-refusal-withheld-"));
  previousEphemeralSessionsDir = process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
  previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = tempDir;
  process.env.OTHERSIDE_CONFIG_DIR = join(tempDir, "config");
  _resetWithheldRefusalsForTests();
  replies = [];
  sent = [];
  registerProviderConfig(mockConfig());
});

afterEach(async () => {
  unregisterProviderConfig(PROVIDER_ID);
  _resetWithheldRefusalsForTests();
  if (previousEphemeralSessionsDir === undefined)
    delete process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
  else process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = previousEphemeralSessionsDir;
  if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
  await rm(tempDir, { recursive: true, force: true });
});

describe("an agent the provider refuses", () => {
  it("reports the refusal to the user and never sends it to a model", async () => {
    replies.push([
      { kind: "message_start" },
      { kind: "message_stop", stop_reason: "refusal", refusal: REFUSAL },
    ]);
    const refused = await runForkLoopInContext(spec(), "fork-refused", spec().ctx);
    expect(refused).toMatchObject({ output: REFUSAL, isError: true, stopReason: "refusal" });

    replies.push([
      { kind: "message_start" },
      { kind: "text_delta", text: FINISHED },
      { kind: "message_stop", stop_reason: "stop" },
    ]);
    const resumed = spec([
      { role: "user", content: [{ type: "text", text: "Probe the endpoint" }] },
      { role: "assistant", content: [{ type: "text", text: refused.output }] },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `Agent "probe" failed: ${JSON.stringify({ status: "failed", reason: refused.output })}`,
          },
        ],
      },
    ]);
    await runForkLoopInContext(resumed, "fork-resumed", resumed.ctx);

    const request = JSON.stringify(sent.at(-1));
    expect(request).not.toContain("Synthetic safety notice");
    expect(request).not.toContain("example.invalid");
    expect(request).toContain(WITHHELD_REFUSAL_TEXT);
  });
});

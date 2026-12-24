import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthStrategy } from "@/engine/contract/auth.ts";
import type { FallbackEfforts, ProviderFeatureFlags } from "@/engine/contract/feature-flags.ts";
import type { LoginFlow } from "@/engine/contract/login.ts";
import type { ProviderPromptAdapter } from "@/engine/contract/prompt-adapter.ts";
import { registerProviderConfig, unregisterProviderConfig } from "@/engine/contract/registry.ts";
import type { ApiProviderSourceId, ProviderConfig } from "@/engine/contract/types.ts";
import type { WireFingerprint } from "@/engine/contract/wire-fingerprint.ts";
import type { ForkEvent, ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { runForkLoopInContext } from "../loop-runner.ts";
import { consumeForkStream } from "../stream-consumer.ts";

const PROVIDER_ID = "reply-text-events-provider" as ProviderId;
const SUMMARY = "Dream complete: consolidated 2 memories, pruned 0.";

let tempDir: string;
let originalEphemeralSessionsDir: string | undefined;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "otherside-reply-text-events-"));
  originalEphemeralSessionsDir = process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = tempDir;
});

afterEach(async () => {
  unregisterProviderConfig(PROVIDER_ID);
  if (originalEphemeralSessionsDir === undefined) {
    delete process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
  } else {
    process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = originalEphemeralSessionsDir;
  }
  await rm(tempDir, { recursive: true, force: true });
});

/** A provider that answers each request with the next scripted reply. */
function registerScriptedProvider(replies: ProviderEvent[][]): void {
  let request = 0;
  const config: ProviderConfig<"openai-completions"> = {
    provider: {
      id: PROVIDER_ID,
      api: "openai-completions",
      sourceId: "builtin" as ApiProviderSourceId,
      label: "Scripted Provider",
      shortKey: "scripted",
    },
    fingerprint: () => ({ name: "test", version: "1" }) as unknown as WireFingerprint,
    translateRequest: () => ({}),
    translateResponse: () => {
      const events = replies[request++] ?? [];
      return (async function* () {
        yield* events;
      })();
    },
    stream: () =>
      (async function* () {
        yield new Uint8Array();
      })(),
    featureFlags: {} as unknown as ProviderFeatureFlags,
    defaultModelId: "scripted-model",
    fallbackEfforts: { levels: [], default: "low" } as unknown as FallbackEfforts,
    deferredOverrides: { excludeFromCatalog: [], alwaysDeclare: [], emitDeferredReminder: false },
    promptAdapter: {} as unknown as ProviderPromptAdapter,
    recoverableError: () => ({ kind: "fail", reason: "test" }),
    usageDetails: { sourceLabel: "scripted" },
    beginLogin: {} as unknown as LoginFlow,
    composeMessages: (_harness: unknown, history: Message[]) => history,
    auth: { strategy: "none" } as unknown as AuthStrategy,
  };
  registerProviderConfig(config);
}

function proseReply(...chunks: string[]): ProviderEvent[] {
  return [
    { kind: "message_start" },
    ...chunks.map((text): ProviderEvent => ({ kind: "text_delta", text })),
    { kind: "message_stop", stop_reason: "stop" },
  ];
}

type ForkTextDelta = Extract<ForkEvent, { kind: "fork_text_delta" }>;

function textDeltas(events: readonly ForkEvent[]): ForkTextDelta[] {
  return events.filter((event): event is ForkTextDelta => event.kind === "fork_text_delta");
}

function requestContext(): RequestContext {
  return {
    provider: PROVIDER_ID,
    model: "scripted-model",
    cwd: tempDir,
    sessionId: "reply-text-events-session",
    permissionMode: "default",
    effort: null,
  };
}

describe("a fork's streamed reply text", () => {
  it("marks where each reply starts when a short closing reply is asked for again", async () => {
    registerScriptedProvider([
      proseReply("Dream complete: ", "consolidated 2 memories, pruned 0."),
      proseReply(SUMMARY),
    ]);
    const emitted: ForkEvent[] = [];
    const ctx = requestContext();

    const result = await runForkLoopInContext(
      {
        name: "dream",
        body: "Consolidate memories.",
        allowSet: new Set(),
        prompt: "Run the dream skill.",
        sink: (event) => emitted.push(event),
        ctx,
      },
      "dream_fork",
      ctx,
    );

    expect(textDeltas(emitted).map((delta) => [delta.text, delta.startsReply === true])).toEqual([
      ["Dream complete: ", true],
      ["consolidated 2 memories, pruned 0.", false],
      [SUMMARY, true],
    ]);
    expect(result.output).toBe(SUMMARY);
  });

  it("marks the reply as starting over when a retry discards what streamed", async () => {
    const emitted: ForkEvent[] = [];
    const stream = (async function* (): AsyncGenerator<ProviderEvent> {
      yield { kind: "text_delta", text: "Dream comp" };
      yield { kind: "stream_reset", reason: "overloaded", attempt: 1 };
      yield { kind: "text_delta", text: SUMMARY };
      yield { kind: "message_stop", stop_reason: "stop" };
    })();

    await consumeForkStream({
      stream,
      ctx: requestContext(),
      forkId: "dream_fork",
      parentRef: {},
      emit: (event) => emitted.push(event),
      finish: async (_event, result) => result,
      appendSidechainRecord: () => {},
    });

    expect(textDeltas(emitted).map((delta) => [delta.text, delta.startsReply === true])).toEqual([
      ["Dream comp", true],
      [SUMMARY, true],
    ]);
  });
});

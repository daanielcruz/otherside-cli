import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { Provider } from "@/engine/contract/types.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { Session } from "@/engine/session/index.ts";
import type { createRecordProviderUsage } from "@/engine/session/usage/record-provider-usage.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { clearBtwTurns, listBtwTurns } from "@/store/btw-store/index.ts";
import { createBtwController } from "@/ui/app/controllers/btw.ts";

beforeAll(() => registerAllProviders());

interface UsageCall {
  provider: string;
  model: string;
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  isSideQuestion: boolean | undefined;
}

function registerStream(factory: (ctx: RequestContext) => AsyncGenerator<ProviderEvent>): {
  captured: RequestContext[];
} {
  const captured: RequestContext[] = [];
  const base = providers.get("xai");
  const fake: Provider = {
    ...base,
    id: "xai",
    startStreamAttempt: (ctx) => {
      captured.push(ctx);
      return {
        events: factory(ctx),
        abort: () => {},
      };
    },
  };
  providers.register(fake);
  return { captured };
}

function makeController(session: Session) {
  const usageCalls: UsageCall[] = [];
  const recordProviderUsage: ReturnType<typeof createRecordProviderUsage> = (
    provider,
    model,
    inputTokens,
    outputTokens,
    _cacheCreation,
    _cacheRead,
    _thinking,
    options,
  ) => {
    usageCalls.push({
      provider,
      model,
      inputTokens,
      outputTokens,
      isSideQuestion: options?.isSideQuestion,
    });
  };
  const controller = createBtwController({
    session,
    currentRequestContext: () => ({
      provider: "xai",
      model: "grok-4.6",
      effort: "high",
      fastMode: false,
      permissionMode: "default",
      sessionId: session.id,
      cwd: session.cwd,
    }),
    currentConfig: () => DEFAULT_CONFIG,
    recordProviderUsage,
  });
  return { controller, usageCalls };
}

afterEach(() => {
  providers.removeOverride("xai");
  clearBtwTurns();
});

describe("createBtwController", () => {
  it("reports No response received only for an empty reply", async () => {
    registerStream(async function* () {
      yield { kind: "message_start", id: "btw-empty" };
      yield { kind: "text_delta", text: "   \n " };
      yield { kind: "message_stop", stop_reason: "stop" };
    });

    const session = new Session("sess-ctrl-1", "/placeholder/workspace");
    const { controller } = makeController(session);
    await controller.runBtwTurn("Anything there?");

    expect(listBtwTurns()[0]?.status).toBe("error");
    expect(listBtwTurns()[0]?.error).toBe("No response received");
  });

  it("shows a thrown error message or Failed to get response when thrown value has no message", async () => {
    const base = providers.get("xai");
    providers.register({
      ...base,
      id: "xai",
      translateRequest: () => {
        throw new Error("Transport unreachable");
      },
    });
    const session = new Session("sess-ctrl-2", "/placeholder/workspace");
    const { controller } = makeController(session);
    await controller.runBtwTurn("First throw");
    expect(listBtwTurns()[0]?.status).toBe("error");
    expect(listBtwTurns()[0]?.error).toBe("Transport unreachable");

    providers.register({
      ...base,
      id: "xai",
      translateRequest: () => {
        throw new Error("   ");
      },
    });
    await controller.runBtwTurn("Blank throw");
    expect(listBtwTurns().at(-1)?.status).toBe("error");
    expect(listBtwTurns().at(-1)?.error).toBe("Failed to get response");
  });

  it("marks an aborted side question as cancelled", async () => {
    registerStream(async function* (ctx) {
      yield { kind: "message_start", id: "btw-abort" };
      await new Promise<void>((resolve) => {
        ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
      });
    });

    const session = new Session("sess-ctrl-3", "/placeholder/workspace");
    const { controller } = makeController(session);
    const pending = controller.runBtwTurn("Wait for cancel");
    await Bun.sleep(10);
    controller.abortPending();
    await pending;

    expect(listBtwTurns()[0]?.status).toBe("cancelled");
  });

  it("records usage with the context route and skips usage if the session id changes mid-flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    registerStream(async function* () {
      yield { kind: "message_start", id: "btw-usage-1" };
      yield { kind: "text_delta", text: "First reply" };
      yield { kind: "usage", inputTokens: 80, outputTokens: 20 };
      yield { kind: "message_stop", stop_reason: "stop" };
    });

    const session = new Session("sess-usage-a", "/placeholder/workspace");
    const { controller, usageCalls } = makeController(session);
    await controller.runBtwTurn("Count usage");
    expect(usageCalls).toEqual([
      {
        provider: "xai",
        model: "grok-4.6",
        inputTokens: 80,
        outputTokens: 20,
        isSideQuestion: true,
      },
    ]);

    const { captured } = registerStream(async function* () {
      yield { kind: "message_start", id: "btw-usage-2" };
      await gate;
      yield { kind: "text_delta", text: "Late reply" };
      yield { kind: "usage", inputTokens: 99, outputTokens: 11 };
      yield { kind: "message_stop", stop_reason: "stop" };
    });

    const inFlight = controller.runBtwTurn("Session changes mid-flight");
    await Bun.sleep(10);
    expect(captured[0]?.sessionId).toMatch(/^sess-usage-a\/side-question-/);
    session.id = "sess-usage-b";
    release();
    await inFlight;

    expect(usageCalls).toHaveLength(1);
  });

  it("derives each side-question session id from the current session id", async () => {
    const { captured } = registerStream(async function* () {
      yield { kind: "message_start", id: "btw-seq" };
      yield { kind: "text_delta", text: "Ok" };
      yield { kind: "message_stop", stop_reason: "stop" };
    });

    const session = new Session("sess-one", "/placeholder/workspace");
    const { controller } = makeController(session);
    await controller.runBtwTurn("First");
    session.id = "sess-two";
    await controller.runBtwTurn("Second");

    expect(captured[0]?.sessionId).toBe("sess-one/side-question-1");
    expect(captured[1]?.sessionId).toBe("sess-two/side-question-2");
  });

  it("threads all real answered exchanges beyond 5 and excludes failed or synthetic answers", async () => {
    const capturedMessages: Array<readonly { role: string; text: string }[]> = [];
    const base = providers.get("xai");
    let replyIndex = 0;
    const replies: Array<ProviderEvent[]> = [
      ...Array.from({ length: 7 }, (_, i) => [
        { kind: "text_delta" as const, text: `Reply ${i + 1}` },
        { kind: "message_stop" as const, stop_reason: "stop" },
      ]),
      // 8th call: synthetic tool-call-only reply
      [
        { kind: "tool_call_complete" as const, id: "tc-1", name: "Read", input: {} },
        { kind: "message_stop" as const, stop_reason: "tool_use" },
      ],
      // 9th call: provider error
      [{ kind: "error" as const, error: "Quota exceeded" }],
      // 10th call: inspects threaded history
      [
        { kind: "text_delta" as const, text: "Final reply" },
        { kind: "message_stop" as const, stop_reason: "stop" },
      ],
    ];
    providers.register({
      ...base,
      id: "xai",
      translateRequest: (ctx, messages, tools) => {
        capturedMessages.push(
          messages.map((m) => ({
            role: m.role,
            text: m.content
              .filter((b): b is { type: "text"; text: string } => b.type === "text")
              .map((b) => b.text)
              .join(""),
          })),
        );
        return base.translateRequest(ctx, messages, tools);
      },
      startStreamAttempt: () => {
        const events = replies[replyIndex++] ?? [];
        return {
          events: (async function* () {
            yield { kind: "message_start", id: `msg-${replyIndex}` };
            yield* events;
          })(),
          abort: () => {},
        };
      },
    });

    const session = new Session("sess-thread", "/placeholder/workspace");
    const { controller } = makeController(session);
    for (let i = 1; i <= 7; i += 1) {
      await controller.runBtwTurn(`Q${i}`);
    }
    await controller.runBtwTurn("Q-synthetic");
    await controller.runBtwTurn("Q-failed");
    await controller.runBtwTurn("Q-final");

    const finalMessages = capturedMessages.at(-1) ?? [];
    const joined = finalMessages.map((m) => `${m.role}:${m.text}`).join("\n");
    for (let i = 1; i <= 7; i += 1) {
      expect(joined).toContain(`user:Q${i}`);
      expect(joined).toContain(`assistant:Reply ${i}`);
    }
    expect(joined).not.toContain("Q-synthetic");
    expect(joined).not.toContain("tried to call Read");
    expect(joined).not.toContain("Q-failed");
  });

  it("adopts an identical pending question instead of aborting it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    let firstSignal: AbortSignal | undefined;
    registerStream(async function* (ctx) {
      calls += 1;
      if (calls === 1) firstSignal = ctx.abortSignal;
      yield { kind: "message_start", id: `msg-adopt-${calls}` };
      await gate;
      yield { kind: "text_delta", text: "Adopted answer" };
      yield { kind: "message_stop", stop_reason: "stop" };
    });

    const session = new Session("sess-adopt", "/placeholder/workspace");
    const { controller } = makeController(session);

    const first = controller.runBtwTurn("same question");
    await Bun.sleep(10);
    const second = controller.runBtwTurn("  same question  ");

    expect(second).toBe(first);
    expect(firstSignal?.aborted).toBe(false);
    expect(calls).toBe(1);
    expect(listBtwTurns()).toHaveLength(1);

    release();
    await Promise.all([first, second]);

    expect(listBtwTurns()).toHaveLength(1);
    expect(listBtwTurns()[0]?.response).toBe("Adopted answer");
  });

  it("records the quota_exhausted message in the btw store instead of No response received", async () => {
    const limitMessage =
      "This request would exceed your account's rate limit. Please try again later.";
    registerStream(async function* () {
      yield { kind: "message_start", id: "btw-quota" };
      yield {
        kind: "quota_exhausted",
        provider: "xai",
        model: "grok-4.6",
        resetEpochMs: null,
        message: limitMessage,
      };
    });

    const session = new Session("sess-quota", "/placeholder/workspace");
    const { controller } = makeController(session);
    await controller.runBtwTurn("Hit limit?");

    expect(listBtwTurns()[0]?.status).toBe("error");
    expect(listBtwTurns()[0]?.error).toBe(limitMessage);
  });
});

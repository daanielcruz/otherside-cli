import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeSessionSignIns,
  openSessionSignIns,
  sessionSignInIds,
} from "@/engine/accounts/session-sign-in.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { Agent } from "@/engine/queue/index.ts";
import { Session } from "@/engine/session/index.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { setActivePasteStore } from "@/kernel/std/paste/registry.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { Broker } from "@/store/app-store/broker.ts";
import { clearBtwTurns, listBtwTurns } from "@/store/btw-store/index.ts";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import { getTranscriptEntries, transcriptStore } from "@/store/transcript/index.ts";
import {
  handleSlashRef,
  recordPanelCommitRef,
  runSubmittedTurnRef,
  submitPromptRef,
} from "@/store/turn-run/index.ts";
import { createStringViewSubmit } from "@/ui/app/dispatch/string-view-dispatch.ts";

beforeAll(() => registerAllProviders());

async function until(predicate: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(5);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

interface CapturedCall {
  ctx: RequestContext;
  aborted: boolean;
}

type StreamResponder = (ctx: RequestContext, call: CapturedCall) => AsyncGenerator<ProviderEvent>;

function createHarness(options: {
  provider?: "xai" | "anthropic";
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max" | null;
  respond: StreamResponder;
}) {
  const providerId = options.provider ?? "xai";
  const model = options.model ?? "grok-4.6";
  const effort = options.effort !== undefined ? options.effort : "high";
  const root = mkdtempSync(join(tmpdir(), "btw-dispatch-"));
  const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");

  const session = new Session("sess-btw-test", root);
  const broker = new Broker(
    {
      provider: providerId,
      model,
      effort,
      fastMode: false,
      permissionMode: "default",
      multiProvider: false,
    },
    {
      findModel: () => ({ provider: providerId }),
      effortLevelsForModel: () => ["low", "medium", "high", "xhigh", "max"],
      defaultEffortForModel: () => "high",
      defaultModelForProvider: () => model,
    },
  );
  const agent = new Agent({
    session,
    broker,
    config: { ...DEFAULT_CONFIG, memoryRecall: false },
  });

  const captured: CapturedCall[] = [];
  const base = providers.get(providerId);
  providers.register({
    ...base,
    id: providerId,
    startStreamAttempt: (ctx) => {
      const call: CapturedCall = { ctx, aborted: false };
      captured.push(call);
      const onAbort = (): void => {
        call.aborted = true;
      };
      ctx.abortSignal?.addEventListener("abort", onAbort, { once: true });
      return {
        events: options.respond(ctx, call),
        abort: () => {
          call.aborted = true;
        },
      };
    },
  });

  const previousRefs = {
    run: runSubmittedTurnRef.current,
    slash: handleSlashRef.current,
    submit: submitPromptRef.current,
    panel: recordPanelCommitRef.current,
  };

  const dispatch = createStringViewSubmit({
    session,
    broker,
    agent,
    version: "0.0.0-test",
    exit: () => {},
  });

  const cleanup = (): void => {
    dispatch.dispose();
    setActivePasteStore(null);
    runSubmittedTurnRef.current = previousRefs.run;
    handleSlashRef.current = previousRefs.slash;
    submitPromptRef.current = previousRefs.submit;
    recordPanelCommitRef.current = previousRefs.panel;
    broker.release();
    closeSessionSignIns(session.id);
    providers.removeOverride(providerId);
    clearBtwTurns();
    overlayStore.setState((prev) => ({ ...prev, openStack: [], pendingChain: [] }));
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    removeScratch(root);
  };

  return { session, broker, agent, dispatch, captured, cleanup };
}

let activeCleanup: (() => void) | null = null;

afterEach(() => {
  activeCleanup?.();
  activeCleanup = null;
  clearBtwTurns();
  overlayStore.setState((prev) => ({ ...prev, openStack: [], pendingChain: [] }));
  transcriptStore.setState((prev) => ({ ...prev, entries: [] }));
});

describe("/btw dispatch and controller lifecycle", () => {
  it("sends a slash-suffixed side-question session id that resolves to the parent session sign-in", async () => {
    const h = createHarness({
      provider: "xai",
      model: "grok-4.6",
      respond: async function* () {
        yield { kind: "message_start", id: "btw-1" };
        yield { kind: "text_delta", text: "Answer." };
        yield { kind: "message_stop", stop_reason: "stop" };
      },
    });
    activeCleanup = h.cleanup;
    openSessionSignIns(h.session.id, { xai: "extra-sign-in-2" });

    h.dispatch.submit("/btw which sign-in?");
    await until(() => listBtwTurns()[0]?.status === "answered", "btw answered");

    expect(h.captured).toHaveLength(1);
    const sid = h.captured[0]!.ctx.sessionId;
    expect(sid).toBeDefined();
    expect(sid!.startsWith(`${h.session.id}/side-question-`)).toBe(true);
    expect(sessionSignInIds({ sessionId: sid! })).toEqual({ xai: "extra-sign-in-2" });
  });

  it("clamps effort to the model default when the active model lacks the broker effort level", async () => {
    const h = createHarness({
      provider: "xai",
      model: "grok-4.6",
      effort: "max",
      respond: async function* () {
        yield { kind: "message_start", id: "btw-effort" };
        yield { kind: "text_delta", text: "Clamped." };
        yield { kind: "message_stop", stop_reason: "stop" };
      },
    });
    activeCleanup = h.cleanup;

    h.dispatch.submit("/btw check effort");
    await until(() => listBtwTurns()[0]?.status === "answered", "btw effort answered");

    expect(h.captured).toHaveLength(1);
    expect(h.captured[0]!.ctx.effort).toBe("high");
  });

  it("records the provider error message in the btw store instead of No response received", async () => {
    const h = createHarness({
      provider: "xai",
      model: "grok-4.6",
      respond: async function* () {
        yield { kind: "message_start", id: "btw-err" };
        yield { kind: "error", error: "Quota exceeded for selected account" };
      },
    });
    activeCleanup = h.cleanup;

    h.dispatch.submit("/btw why did this fail?");
    await until(() => listBtwTurns()[0]?.status === "error", "btw error settled");

    expect(listBtwTurns()[0]?.error).toBe("Quota exceeded for selected account");
  });

  it("aborts the pending side question and empties the btw store on session finalizer", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = createHarness({
      provider: "xai",
      model: "grok-4.6",
      respond: async function* (ctx) {
        yield { kind: "message_start", id: "btw-pending" };
        await new Promise<void>((resolve) => {
          if (ctx.abortSignal?.aborted) {
            resolve();
            return;
          }
          ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
          void gate.then(resolve);
        });
      },
    });
    activeCleanup = h.cleanup;

    h.dispatch.submit("/btw still waiting");
    await until(() => h.captured.length === 1 && listBtwTurns().length === 1, "btw started");

    const signal = h.captured[0]!.ctx.abortSignal;
    expect(signal?.aborted).toBe(false);

    h.dispatch.dispose();
    release();

    expect(signal?.aborted).toBe(true);
    expect(listBtwTurns()).toEqual([]);
  });

  it("handles bare /btw across empty, answered, and pending states without duplicating the overlay", async () => {
    let release!: () => void;
    let blockPending = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = createHarness({
      provider: "xai",
      model: "grok-4.6",
      respond: async function* (ctx) {
        yield { kind: "message_start", id: "btw-reopen" };
        if (blockPending) {
          await new Promise<void>((resolve) => {
            ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
            void gate.then(resolve);
          });
        }
        yield { kind: "text_delta", text: "Remembered answer." };
        yield { kind: "message_stop", stop_reason: "stop" };
      },
    });
    activeCleanup = h.cleanup;

    // 1. Empty store -> prints usage line, does not open overlay
    h.dispatch.submit("/btw");
    await until(
      () => getTranscriptEntries().some((e) => e.text.includes("Usage: /btw <your question>")),
      "usage feedback printed",
    );
    expect(overlayStore.getState().openStack).toHaveLength(0);

    // 2. Answered exchange -> bare /btw reopens panel on last answer, and never stacks twice
    h.dispatch.submit("/btw remember this");
    await until(() => listBtwTurns()[0]?.status === "answered", "first btw answered");
    overlayStack.closeTop();
    expect(overlayStore.getState().openStack).toHaveLength(0);

    h.dispatch.submit("/btw");
    await until(
      () => overlayStore.getState().openStack.at(-1)?.name === "btw",
      "btw panel reopened on last answer",
    );
    expect(overlayStore.getState().openStack).toHaveLength(1);

    // Calling bare /btw while already on top does not push a second overlay
    h.dispatch.submit("/btw");
    await Bun.sleep(20);
    expect(overlayStore.getState().openStack).toHaveLength(1);

    // 3. Pending question -> bare /btw reopens panel on the pending turn
    overlayStack.closeTop();
    blockPending = true;
    h.dispatch.submit("/btw slow question");
    await until(() => listBtwTurns().at(-1)?.status === "pending", "pending btw started");
    overlayStack.closeTop();
    expect(overlayStore.getState().openStack).toHaveLength(0);

    h.dispatch.submit("/btw");
    await until(
      () => overlayStore.getState().openStack.at(-1)?.name === "btw",
      "btw panel reopened on pending turn",
    );
    expect(overlayStore.getState().openStack).toHaveLength(1);
    expect(listBtwTurns().at(-1)?.status).toBe("pending");

    release();
    await until(() => listBtwTurns().at(-1)?.status === "answered", "pending btw finished");
  });
});

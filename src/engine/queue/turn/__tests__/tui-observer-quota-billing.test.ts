import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnFailure } from "@/engine/queue/turn/turn-error.ts";
import { Session } from "@/engine/session/record/state.ts";
import type { ErrorMeta } from "@/engine/transport/error-meta.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";
import { makeTuiTurnObserver } from "../tui-observer.ts";
import { makeTuiObserverDeps } from "./tui-observer-deps.ts";

const broker: BrokerHandle = {
  read: () => ({
    provider: "anthropic",
    model: "claude-haiku-5-5",
    effort: "high",
    fastMode: false,
    permissionMode: "default",
    multiProvider: false,
  }),
  dispatch: () => {},
};

const billingMeta: ErrorMeta = {
  source: "stream-retry",
  errorClass: "quota-rate-limit",
  modal: true,
  retryable: false,
  title: "Credit balance too low",
  summary: "Credits or payment ran out.",
  rawDetail: "",
  actions: [],
  providerContext: { provider: "anthropic", model: "claude-haiku-5-5", failure: "billing" },
};

function quotaEvent(
  failure: "billing" | "usage_limit",
  meta: ErrorMeta,
): Extract<AgentEvent, { kind: "quota_exhausted" }> {
  return {
    kind: "quota_exhausted",
    provider: "anthropic",
    model: "claude-haiku-5-5",
    resetEpochMs: null,
    message: "Your credit balance is too low to access the Anthropic API.",
    reason: "quota",
    meta,
  };
}

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "otherside-quota-billing-"));
});

afterEach(() => {
  removeScratch(base);
});

describe("quota refusals in the transcript surface", () => {
  it("shows a billing refusal as the provider's error, not a reset chooser", () => {
    const session = new Session("quota-billing", base);
    const calls: string[] = [];
    const shown: TurnFailure[] = [];
    const pushes: string[] = [];
    const { observer } = makeTuiTurnObserver(
      makeTuiObserverDeps(
        { session, broker, turnState: broker.read() },
        {
          handleQuotaExhausted: () => calls.push("chooser"),
          reportTurnError: async (failure) => {
            shown.push(failure);
          },
          emitPushEvent: (type, payload) => pushes.push(`${type}:${payload}`),
        },
      ),
    );
    observer.quota_exhausted?.(quotaEvent("billing", billingMeta));
    expect(calls).toEqual([]);
    expect(shown).toEqual([
      { meta: billingMeta, message: quotaEvent("billing", billingMeta).message },
    ]);
    expect(pushes).toEqual([]);
  });

  it("keeps the reset chooser for a usage window that resets", () => {
    const session = new Session("quota-window", base);
    const calls: Array<number | null> = [];
    const shown: TurnFailure[] = [];
    const { observer } = makeTuiTurnObserver(
      makeTuiObserverDeps(
        { session, broker, turnState: broker.read() },
        {
          handleQuotaExhausted: (resetEpochMs) => calls.push(resetEpochMs),
          reportTurnError: async (failure) => {
            shown.push(failure);
          },
        },
      ),
    );
    const windowMeta: ErrorMeta = {
      ...billingMeta,
      providerContext: { provider: "anthropic", failure: "usage_limit" },
    };
    observer.quota_exhausted?.(quotaEvent("usage_limit", windowMeta));
    expect(calls).toEqual([null]);
    expect(shown).toEqual([]);
  });

  it("names the provider of the conversation's own stop, and none for a delegated agent's", () => {
    const session = new Session("quota-provider", base);
    const calls: unknown[][] = [];
    const { observer } = makeTuiTurnObserver(
      makeTuiObserverDeps(
        { session, broker, turnState: broker.read() },
        { handleQuotaExhausted: (...args) => calls.push(args) },
      ),
    );
    const windowMeta: ErrorMeta = {
      ...billingMeta,
      providerContext: { provider: "anthropic", failure: "usage_limit" },
    };
    observer.quota_exhausted?.(quotaEvent("usage_limit", windowMeta));
    observer.fork_quota_exhausted?.({
      kind: "fork_quota_exhausted",
      forkId: "fork-1",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      resetEpochMs: null,
      message: "Usage limit reached.",
    });
    expect(calls).toEqual([[null, "anthropic"], [null]]);
  });
});

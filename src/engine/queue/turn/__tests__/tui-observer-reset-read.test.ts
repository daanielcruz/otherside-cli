import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "@/engine/session/record/state.ts";
import { resetUsageResetsForTests, setUsageResetsForTests } from "@/engine/session/usage/resets.ts";
import type { ErrorMeta } from "@/engine/transport/error-meta.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";
import { makeTuiTurnObserver } from "../tui-observer.ts";
import { makeTuiObserverDeps } from "./tui-observer-deps.ts";

const broker: BrokerHandle = {
  read: () => ({
    provider: "codex",
    model: "fixture-model",
    effort: "high",
    fastMode: false,
    permissionMode: "default",
    multiProvider: false,
  }),
  dispatch: () => {},
};

const RESET_AT = Date.parse("2099-01-01T05:00:00.000Z");

function stopMeta(failure: "billing" | "usage_limit"): ErrorMeta {
  return {
    source: "stream-retry",
    errorClass: "quota-rate-limit",
    modal: true,
    retryable: false,
    title: "Usage limit reached",
    summary: "The usage limit was reached.",
    rawDetail: "",
    actions: [],
    providerContext: { provider: "codex", failure },
  };
}

function quotaStop(
  overrides: Partial<Extract<AgentEvent, { kind: "quota_exhausted" }>> = {},
): Extract<AgentEvent, { kind: "quota_exhausted" }> {
  return {
    kind: "quota_exhausted",
    provider: "codex",
    model: "fixture-model",
    resetEpochMs: RESET_AT,
    message: "Usage limit reached.",
    reason: "quota",
    meta: stopMeta("usage_limit"),
    ...overrides,
  };
}

let base: string;
let statusReads: boolean[];

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "otherside-reset-read-"));
  statusReads = [];
  setUsageResetsForTests("codex", {
    ready: () => true,
    status: async ({ atLimit }) => {
      statusReads.push(atLimit);
      return { available: 0, resets: [] };
    },
    perform: async () => {
      throw new Error("A quota stop never performs a reset");
    },
  });
});

afterEach(() => {
  resetUsageResetsForTests();
  removeScratch(base);
});

function observer() {
  const session = new Session("reset-read", base);
  return makeTuiTurnObserver(makeTuiObserverDeps({ session, broker, turnState: broker.read() }))
    .observer;
}

describe("the terminal's quota stop", () => {
  it("starts the reset status read for the conversation's own stop", () => {
    observer().quota_exhausted?.(quotaStop());
    expect(statusReads).toEqual([true]);
  });

  it("starts no read for a depleted balance or a rate limit", () => {
    const turn = observer();
    turn.quota_exhausted?.(quotaStop({ meta: stopMeta("billing") }));
    turn.quota_exhausted?.(quotaStop({ reason: "rate_limited", resetEpochMs: RESET_AT + 1 }));
    expect(statusReads).toEqual([]);
  });

  it("starts no read for a delegated agent's stop", () => {
    observer().fork_quota_exhausted?.({
      kind: "fork_quota_exhausted",
      forkId: "fixture-fork",
      provider: "codex",
      model: "fixture-model",
      resetEpochMs: RESET_AT,
      message: "Usage limit reached.",
      reason: "quota",
    });
    expect(statusReads).toEqual([]);
  });
});

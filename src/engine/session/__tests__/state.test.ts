import { describe, expect, it } from "bun:test";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";
import type { BrokerHandle, BrokerState } from "@/kernel/std/types/request.ts";
import {
  lineToRecords,
  SessionChain,
  type SessionMetaRecord,
  type SessionRecord,
  serializeRecord,
} from "../record/index.ts";
import { restoreBrokerStateOnRewind } from "../rewind.ts";
import {
  latestContextUsageSnapshotFromSessionRecords,
  resolveSessionBrokerState,
  type SessionBrokerState,
  sessionMetaFromBrokerState,
} from "../state.ts";

registerAllProviders();

const FALLBACK: SessionBrokerState = {
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  effort: "high",
};

function meta(fields: Partial<SessionMetaRecord>): SessionMetaRecord {
  return {
    type: "session_meta",
    ts: "2026-07-03T00:00:00Z",
    cwd: "/tmp",
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    ...fields,
  };
}

describe("permission mode persistence", () => {
  it("round-trips a mode selected without sending another prompt", () => {
    const record = meta({ permissionMode: "accept-edits" });
    const line = serializeRecord(record, new SessionChain(), {
      sessionId: "session",
      cwd: "/workspace",
    });
    expect(lineToRecords(line)).toContainEqual(
      expect.objectContaining({ type: "session_meta", permissionMode: "accept-edits" }),
    );
  });
  it("restores a newer mode even when resume projects configuration before messages", () => {
    const restored = resolveSessionBrokerState(
      [
        meta({ permissionMode: "yolo", ts: "2026-07-03T00:00:00.001Z" }),
        {
          type: "user_message",
          content: "hello",
          permissionMode: "default",
          ts: "2026-07-03T00:00:00Z",
        },
      ],
      FALLBACK,
    );
    expect(restored.permissionMode).toBe("yolo");
  });
  it("lets a newer prompt's mode supersede the initial configuration", () => {
    const restored = resolveSessionBrokerState(
      [
        meta({ permissionMode: "default", ts: "2026-07-03T00:00:00Z" }),
        {
          type: "user_message",
          content: "hello",
          permissionMode: "accept-edits",
          ts: "2026-07-03T00:00:00.001Z",
        },
      ],
      FALLBACK,
    );
    expect(restored.permissionMode).toBe("accept-edits");
  });
});

describe("resolveSessionBrokerState — ultracode restore", () => {
  it("restores ultracode=true recorded by the session", () => {
    const res = resolveSessionBrokerState([meta({ ultracode: true, effort: "xhigh" })], FALLBACK);
    expect(res.ultracode).toBe(true);
  });

  it("restores ultracode=false even when the pre-resume broker had it on (no fallback leak)", () => {
    const res = resolveSessionBrokerState([meta({ ultracode: false, effort: "high" })], {
      ...FALLBACK,
      ultracode: true,
    });
    expect(res.ultracode).toBe(false);
  });

  it("leaves ultracode undefined when no record carries it, so config fallback owns it", () => {
    const res = resolveSessionBrokerState([meta({ effort: "high" })], {
      ...FALLBACK,
      ultracode: true,
    });
    expect(res.ultracode).toBeUndefined();
  });

  it("takes the last recorded ultracode when it changes across metas", () => {
    const res = resolveSessionBrokerState(
      [meta({ ultracode: true, effort: "xhigh" }), meta({ ultracode: false, effort: "high" })],
      FALLBACK,
    );
    expect(res.ultracode).toBe(false);
  });
});

describe("resolveSessionBrokerState — Multi-provider restore", () => {
  it("restores the session's own recorded setting over the fallback", () => {
    const res = resolveSessionBrokerState([meta({ multiProvider: true })], {
      ...FALLBACK,
      multiProvider: false,
    });
    expect(res.multiProvider).toBe(true);
  });

  it("takes the last recorded setting when it changes across metas", () => {
    const res = resolveSessionBrokerState(
      [meta({ multiProvider: true }), meta({ multiProvider: false })],
      FALLBACK,
    );
    expect(res.multiProvider).toBe(false);
  });

  it("keeps the fallback when no record carries one, and drops invalid values", () => {
    const noRecord = resolveSessionBrokerState([meta({})], { ...FALLBACK, multiProvider: true });
    expect(noRecord.multiProvider).toBe(true);
    const invalid = resolveSessionBrokerState(
      [meta({ multiProvider: "yes" as unknown as boolean })],
      { ...FALLBACK, multiProvider: true },
    );
    expect(invalid.multiProvider).toBe(true);
  });

  it.each([
    ["default", true],
    ["disabled", false],
    ["feudalism", false],
  ] as const)("reads an earlier build's %s routing mode as on: %p", (mode, on) => {
    const res = resolveSessionBrokerState([meta({ orchestrationMode: mode })], {
      ...FALLBACK,
      multiProvider: !on,
    });
    expect(res.multiProvider).toBe(on);
  });

  it("never writes the earlier routing mode into a new meta record", () => {
    const record = sessionMetaFromBrokerState(
      { cwd: "/fixture", storageCwd: "/fixture" },
      {
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        effort: "high",
        fastMode: false,
        ultracode: false,
        multiProvider: true,
      },
      "2026-07-03T00:00:00Z",
    );
    expect(record.multiProvider).toBe(true);
    expect(record).not.toHaveProperty("orchestrationMode");
  });
});

describe("resolveSessionBrokerState — route restore", () => {
  function assistantStamp(provider: string, model: string): SessionRecord {
    return {
      type: "assistant_message",
      ts: "2026-07-03T00:00:00Z",
      content: "streamed under the turn's route",
      provider,
      model,
    };
  }

  /**
   * Regression: a route switched mid-turn keeps stamping the OLD route on the
   * in-flight turn's assistant records after the meta that names the new one;
   * resume then restored the old route. The meta snapshots the broker the user
   * chose, so later per-request stamps must not steer the restore.
   */
  it("restores the last meta route over later stamps from an in-flight turn", () => {
    const res = resolveSessionBrokerState(
      [
        meta({ model: "claude-opus-5-5", effort: "high" }),
        assistantStamp("anthropic", "claude-opus-5-5"),
        meta({ model: "claude-sonnet-5-5", effort: "high" }),
        assistantStamp("anthropic", "claude-opus-5-5"),
        assistantStamp("anthropic", "claude-opus-5-5"),
      ],
      FALLBACK,
    );
    expect(res.model).toBe("claude-sonnet-5-5");
    expect(res.effort).toBe("high");
  });

  it("still follows record stamps when the session carries no meta route", () => {
    const res = resolveSessionBrokerState(
      [assistantStamp("anthropic", "claude-opus-5-5")],
      FALLBACK,
    );
    expect(res.model).toBe("claude-opus-5-5");
  });

  it("takes the last meta when the route changes across metas", () => {
    const res = resolveSessionBrokerState(
      [meta({ model: "claude-fable-5-2" }), meta({ model: "claude-opus-5-5" })],
      FALLBACK,
    );
    expect(res.model).toBe("claude-opus-5-5");
  });

  it("resumes an unknown provider through the fallback provider's model resolution", () => {
    const fallback: SessionBrokerState = {
      provider: "codex",
      model: "gpt-6-astra",
      effort: "high",
    };
    const res = resolveSessionBrokerState(
      [meta({ provider: "retired-provider", model: "retired-model", effort: "high" })],
      fallback,
    );
    expect(res.provider).toBe("codex");
    expect(res.model).toBe("gpt-6.3-astra");
    expect(res.effort).toBe("high");
  });

  it.each([
    "gpt-5.6-terra",
    "gpt-5.6-terra[1m]",
  ])("restores retired Terra route %s through metadata, stamps, and fallback state", (model) => {
    const fallback: SessionBrokerState = { provider: "codex", model, effort: "high" };
    for (const records of [
      [],
      [meta({ provider: "codex", model, effort: "high" })],
      [assistantStamp("codex", model)],
    ]) {
      expect(resolveSessionBrokerState(records, fallback)).toMatchObject({
        provider: "codex",
        model: "gpt-6.1-terra",
        effort: "high",
      });
    }
  });

  it.each([
    "gemini-3.8-flash",
    "gemini-3.7-flash",
    "gemini-3.6-flash",
    "gemini-3.1-pro",
  ])("restores retired Gemini route %s on Gemini 4 Hydrogen at its saved effort", (model) => {
    const fallback: SessionBrokerState = { provider: "antigravity", model, effort: "low" };
    for (const records of [[], [meta({ provider: "antigravity", model, effort: "low" })]]) {
      expect(resolveSessionBrokerState(records, fallback)).toMatchObject({
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        effort: "low",
      });
    }
    expect(
      resolveSessionBrokerState([assistantStamp("antigravity", model)], fallback),
    ).toMatchObject({ provider: "antigravity", model: "gemini-4-hydrogen" });
  });

  it.each([
    "low",
    "medium",
    "high",
  ] as const)("restores a session saved on Gemini 4 Argon at %s on Gemini 4 Carbon at that effort", (effort) => {
    const model = "gemini-4-argon";
    const fallback: SessionBrokerState = { provider: "antigravity", model, effort };
    for (const records of [[], [meta({ provider: "antigravity", model, effort })]]) {
      expect(resolveSessionBrokerState(records, fallback)).toMatchObject({
        provider: "antigravity",
        model: "gemini-4-carbon",
        effort,
      });
    }
    expect(
      resolveSessionBrokerState([assistantStamp("antigravity", model)], fallback),
    ).toMatchObject({ provider: "antigravity", model: "gemini-4-carbon" });
  });

  it.each([
    ["anthropic", "claude-fable-5-1", "claude-opus-5-6"],
    ["anthropic", "claude-mythos-5-1", "claude-opus-5-6"],
    ["antigravity", "gpt-oss-120b-medium", "gemini-4-hydrogen"],
    ["antigravity", "claude-sonnet-4-6", "gemini-4-hydrogen"],
    ["antigravity", "claude-opus-4-6-thinking", "gemini-4-hydrogen"],
  ] as const)("restores a session saved on %s/%s on the provider default", (provider, model, expected) => {
    const res = resolveSessionBrokerState([meta({ provider, model, effort: "high" })], FALLBACK);
    expect(res).toMatchObject({ provider, model: expected });
  });

  it("restarts a model the catalog no longer offers on its provider's default", () => {
    const res = resolveSessionBrokerState(
      [meta({ model: "claude-retired-1", effort: "xhigh" })],
      FALLBACK,
    );
    expect(res.model).toBe("claude-opus-5-6");
    expect(res.effort).toBe("xhigh");
  });
});

describe("restoreBrokerStateOnRewind", () => {
  function restore(target: SessionBrokerState): Readonly<BrokerState> {
    let state: BrokerState = {
      provider: "codex",
      model: "test-model",
      effort: "high",
      fastMode: false,
      ultracode: true,
      permissionMode: "default",
      multiProvider: false,
    };
    const broker: BrokerHandle = {
      read: () => state,
      dispatch: (event) => {
        if (event.kind === "set_provider") {
          state = {
            ...state,
            provider: event.provider as BrokerState["provider"],
            model: event.model as string,
            effort: "high",
            fastMode: (event.fastMode as boolean | undefined) ?? state.fastMode,
          };
        } else if (event.kind === "set_model") {
          state = { ...state, model: event.model as string, effort: "high" };
        } else if (event.kind === "set_effort") {
          state = { ...state, effort: event.effort as EffortLevel | null, ultracode: false };
        } else if (event.kind === "set_fast_mode") {
          state = { ...state, fastMode: event.enabled as boolean };
        } else if (event.kind === "set_ultracode") {
          state = {
            ...state,
            ultracode: event.enabled as boolean,
            effort: (event.effort as EffortLevel | undefined) ?? "high",
          };
        }
      },
    };
    restoreBrokerStateOnRewind({
      broker,
      target,
      runtimeConfig: { ultracode: true, ultracodeEffort: "high" } as UserConfig,
      suppressRef: { current: false },
      persistedRef: { current: "" },
    });
    return broker.read();
  }

  it("keeps the session-recorded ultracode effort instead of applying the config default", () => {
    const restored = restore({
      provider: "codex",
      model: "test-model",
      effort: "max",
      fastMode: false,
      ultracode: true,
    });

    expect(restored.ultracode).toBe(true);
    expect(restored.effort).toBe("max");
  });

  it("keeps session-recorded ultracode disabled even when config enables it", () => {
    const restored = restore({
      provider: "codex",
      model: "test-model",
      effort: "xhigh",
      fastMode: false,
      ultracode: false,
    });

    expect(restored.ultracode).toBe(false);
    expect(restored.effort).toBe("xhigh");
  });

  it("never switches the active provider or model back to the historic turn's route", () => {
    const restored = restore({
      provider: "anthropic",
      model: "claude-opus-4-6",
      effort: "low",
      fastMode: true,
      ultracode: false,
    });

    expect(restored.provider).toBe("codex");
    expect(restored.model).toBe("test-model");
    expect(restored.effort).toBe("high");
    expect(restored.fastMode).toBe(false);
    expect(restored.ultracode).toBe(true);
  });
});

describe("latestContextUsageSnapshotFromSessionRecords with separate usageRecords", () => {
  it("returns usage snapshot when a usage record (estimated: true) in usageRecords is newer than the last assistant_message", () => {
    const records: SessionRecord[] = [
      {
        type: "assistant_message",
        ts: "2026-07-03T00:00:00.000Z",
        content: "hello",
      },
    ];
    const usageRecords: SessionRecord[] = [
      {
        type: "usage",
        ts: "2026-07-03T00:00:01.000Z",
        estimated: true,
        provider: "anthropic",
        model: "claude-3-5-sonnet",
        session_id: "s1",
        request_count: 1,
        input_tokens: 500,
        output_tokens: 100,
        thought_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    ];

    const snapshot = latestContextUsageSnapshotFromSessionRecords(records, undefined, usageRecords);
    expect(snapshot).not.toBeNull();
    expect(snapshot?.inputTokens).toBe(500);
  });

  it("does not return usage record when a compaction_mark in records is newer than the usage record", () => {
    const records: SessionRecord[] = [
      {
        type: "compaction_mark",
        ts: "2026-07-03T00:00:02.000Z",
        summary_ref: "compaction-1",
      },
    ];
    const usageRecords: SessionRecord[] = [
      {
        type: "usage",
        ts: "2026-07-03T00:00:01.000Z",
        estimated: true,
        provider: "anthropic",
        model: "claude-3-5-sonnet",
        session_id: "s1",
        request_count: 1,
        input_tokens: 500,
        output_tokens: 100,
        thought_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    ];

    const snapshot = latestContextUsageSnapshotFromSessionRecords(records, undefined, usageRecords);
    expect(snapshot).toBeNull();
  });
});

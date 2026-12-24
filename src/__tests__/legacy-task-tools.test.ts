import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthStrategy } from "@/engine/contract/auth.ts";
import type { FallbackEfforts, ProviderFeatureFlags } from "@/engine/contract/feature-flags.ts";
import type { LoginFlow } from "@/engine/contract/login.ts";
import type { ProviderPromptAdapter } from "@/engine/contract/prompt-adapter.ts";
import { registerProviderConfig, unregisterProviderConfig } from "@/engine/contract/registry.ts";
import type { ApiProviderSourceId, ProviderConfig } from "@/engine/contract/types.ts";
import type { WireFingerprint } from "@/engine/contract/wire-fingerprint.ts";
import { forceCompact } from "@/engine/queue/runtime/compact/manual.ts";
import type { CompactOrchestrationDeps } from "@/engine/queue/runtime/compact/support.ts";
import { appendRecord } from "@/engine/session/append.ts";
import { loadSessionForResume } from "@/engine/session/persist.ts";
import type { SessionRecord } from "@/engine/session/record/schema.ts";
import { Session } from "@/engine/session/record/state.ts";
import { createResumeSession, type ResumeSessionDeps } from "@/engine/session/resume.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { sanitizeMessages } from "@/engine/translator/index.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { HistoryProjection } from "@/modes/acp/session/history.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";

const LEGACY_PROVIDER_ID = "legacy-task-compact-fixture" as ProviderId;

async function writeLegacyTaskSession(sessionId: string, cwd: string): Promise<void> {
  const persisted = new Session(sessionId, cwd);
  const ts = "2026-01-15T10:00:00.000Z";
  await appendRecord(persisted, {
    type: "session_meta",
    ts,
    cwd,
    provider: "anthropic",
    model: "claude-sonnet-5",
  });
  await appendRecord(persisted, {
    type: "user_message",
    ts,
    content: "Audit the router and verify tests.",
  });
  await appendRecord(persisted, {
    type: "tool_call",
    ts,
    tool_name: "TaskCreate",
    call_id: "call_tc_1",
    args: { subject: "Audit router", description: "Check all routes" },
  });
  await appendRecord(persisted, {
    type: "tool_result",
    ts,
    call_id: "call_tc_1",
    result: "Task #1 created successfully: Audit router",
    is_error: false,
  });
  await appendRecord(persisted, {
    type: "task_plan",
    ts,
    tasks: [{ subject: "Audit router", status: "pending" }],
  });
  await appendRecord(persisted, {
    type: "tool_call",
    ts,
    tool_name: "TaskUpdate",
    call_id: "call_tu_1",
    args: { taskId: "1", status: "completed" },
  });
  await appendRecord(persisted, {
    type: "tool_result",
    ts,
    call_id: "call_tu_1",
    result: "Updated task #1 status",
    is_error: false,
  });
  await appendRecord(persisted, {
    type: "task_plan",
    ts,
    tasks: [{ subject: "Audit router", status: "completed" }],
  });
  await appendRecord(persisted, {
    type: "assistant_message",
    ts,
    content: "Router audit complete.",
  });
}

function registerFixtureProvider(capturedMessages: Message[][]): void {
  const providerConfig: ProviderConfig<"openai-completions"> = {
    provider: {
      id: LEGACY_PROVIDER_ID,
      api: "openai-completions",
      sourceId: "builtin" as ApiProviderSourceId,
      label: "Legacy Fixture",
      shortKey: "legacy",
    },
    fingerprint: () => ({ name: "legacy", version: "1" }) as unknown as WireFingerprint,
    translateRequest: (_ctx, messages) => {
      capturedMessages.push(messages);
      return { messages };
    },
    translateResponse: () =>
      (async function* (): AsyncIterable<ProviderEvent> {
        yield { kind: "message_start" };
        yield {
          kind: "text_delta",
          text: "<summary>Compacted legacy task session. Audited the router, verified all routes and test cases, and confirmed every legacy TaskCreate and TaskUpdate tool call paired with its result.</summary>",
        };
        yield { kind: "message_stop", stop_reason: "stop" };
      })(),
    stream: () =>
      (async function* () {
        yield new Uint8Array();
      })(),
    featureFlags: {} as unknown as ProviderFeatureFlags,
    defaultModelId: "fixture-model",
    fallbackEfforts: { levels: [], default: "low" } as unknown as FallbackEfforts,
    deferredOverrides: {
      excludeFromCatalog: [],
      alwaysDeclare: [],
      emitDeferredReminder: false,
    },
    promptAdapter: {} as unknown as ProviderPromptAdapter,
    recoverableError: () => ({ kind: "fail" as const, reason: "fixture" }),
    usageDetails: { sourceLabel: "fixture" },
    beginLogin: {} as unknown as LoginFlow,
    composeMessages: (_harness: unknown, history: Message[]) => history,
    auth: { strategy: "none" } as unknown as AuthStrategy,
  };
  registerProviderConfig(providerConfig);
}

describe("legacy sessions with TaskCreate and TaskUpdate records", () => {
  let root: string;
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    registerAllBuiltins();
    root = mkdtempSync(join(tmpdir(), "otherside-legacy-task-session-"));
    savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  });

  afterEach(() => {
    unregisterProviderConfig(LEGACY_PROVIDER_ID);
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    removeScratch(root);
  });

  it("loads, resumes, replays in terminal and ACP history, and compacts with paired tool results", async () => {
    const sessionId = "legacy-task-fixture-session";
    const cwd = process.cwd();
    await writeLegacyTaskSession(sessionId, cwd);

    // 1. Load from disk and verify provider messages preserve every tool_use + tool_result pair.
    const loaded = await loadSessionForResume(sessionId, cwd);
    const messages = sanitizeMessages(sessionRecordsToMessages(loaded.records));
    const toolUseIds = messages.flatMap((message) =>
      message.content.flatMap((block) =>
        block.type === "tool_use" ? [{ id: block.id, name: block.name }] : [],
      ),
    );
    const toolResultIds = messages.flatMap((message) =>
      message.content.flatMap((block) => (block.type === "tool_result" ? [block.tool_use_id] : [])),
    );
    expect(toolUseIds).toEqual([
      { id: "call_tc_1", name: "TaskCreate" },
      { id: "call_tu_1", name: "TaskUpdate" },
    ]);
    expect(toolResultIds).toEqual(["call_tc_1", "call_tu_1"]);

    // 2. Resume into a live session.
    const noop = (): void => {};
    const live = new Session("current-session", cwd);
    let replayedEntries = [] as ReturnType<typeof sessionRecordsToTranscript>;
    const resume = createResumeSession({
      session: live,
      broker: {
        read: () => ({
          provider: "anthropic",
          model: "claude-sonnet-5",
          effort: "high",
          fastMode: false,
          permissionMode: "default",
          ultracode: false,
        }),
        dispatch: noop,
      },
      agent: {
        resetSessionScopedPermissions: noop,
        rebindSessionIdentity: noop,
        discardInjections: noop,
      },
      sessionTitle: { setTitle: noop, setAttempted: noop, reset: noop },
      createPasteStore: () => ({ clear: noop }),
      recordsToTranscript: (records: SessionRecord[]) => {
        replayedEntries = sessionRecordsToTranscript(records);
        return replayedEntries;
      },
      getRuntimeConfig: () => DEFAULT_CONFIG,
      setTranscript: noop,
      setMainLastContext: noop,
      setUsageByProvider: noop,
      setMainTokenTotals: noop,
      pasteStoreRef: { current: { clear: noop } },
      suppressBrokerPersistenceRef: { current: false },
      persistedSessionBrokerStateRef: { current: "" },
      nextTranscriptId: (prefix: string) => `${prefix}_legacy`,
      transcriptBatch: { flushNow: noop },
      runSessionFinalizers: noop,
      resetRenderSurface: noop,
    } as unknown as ResumeSessionDeps);

    await resume(sessionId);
    expect(live.id).toBe(sessionId);
    expect(live.messages.length).toBeGreaterThanOrEqual(4);

    // 3. Terminal replay preserves user, legacy tool rows, and assistant text without crashing.
    expect(replayedEntries.some((entry) => entry.kind === "user")).toBe(true);
    expect(
      replayedEntries.filter((entry) => entry.kind === "tool").map((entry) => entry.title),
    ).toEqual(["TaskCreate", "TaskUpdate"]);
    expect(replayedEntries.some((entry) => entry.text.includes("Router audit complete."))).toBe(
      true,
    );

    // 4. ACP history replay falls back to generic tool kind "other" and keeps historical task_plan.
    for (const version of [1, 2] as const) {
      const projection = new HistoryProjection({
        sessionId,
        version,
        cwd,
        images: "omit",
        sidechain: false,
        fromStart: true,
        subagents: new Map(),
      });
      const updates = projection.records(loaded.records, "legacy").map((item) => item.update);
      const toolCalls = updates.filter(
        (update) =>
          (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
          typeof update.title === "string",
      );
      expect(toolCalls.map((update) => ({ title: update.title, kind: update.kind }))).toEqual([
        { title: "TaskCreate", kind: "other" },
        { title: "TaskUpdate", kind: "other" },
      ]);
      const expectedPlanUpdate = version === 2 ? "plan_update" : "plan";
      expect(updates.filter((update) => update.sessionUpdate === expectedPlanUpdate)).toHaveLength(
        2,
      );
    }

    // 5. Compaction runs cleanly and sends paired legacy tool calls/results to the summarizer.
    const captured: Message[][] = [];
    registerFixtureProvider(captured);
    const ctx: RequestContext = {
      provider: LEGACY_PROVIDER_ID,
      model: "fixture-model",
      effort: null,
      permissionMode: "default",
      sessionId: live.id,
      cwd,
    };
    const compactDeps: CompactOrchestrationDeps = {
      agentDeps: {
        session: live,
        config: DEFAULT_CONFIG,
        broker: {
          read: () => ({
            provider: LEGACY_PROVIDER_ID,
            model: "fixture-model",
            effort: null,
            fastMode: false,
            permissionMode: "default",
            multiProvider: false,
          }),
          subscribe: () => () => {},
          dispatch: noop,
        },
        hooks: {},
        permission: async () => ({ kind: "allow" }),
      } as unknown as CompactOrchestrationDeps["agentDeps"],
      state: {
        rapidRefillBreakerOpen: false,
        rapidRefillCount: 0,
        consecutiveCompactFailures: 0,
        turnsSinceLast: 1,
        lastAutoCompactAttemptTurnId: null,
      },
      turnId: null,
      activeAbortController: () => null,
      setActiveAbortController: noop,
      injections: makeQueue(),
      makeCtx: () => ctx,
    };

    const compacted = await forceCompact(compactDeps);
    expect(compacted.summary).toContain("Compacted legacy task session.");
    expect(captured.length).toBeGreaterThan(0);
    const summarizedBlocks = captured[0]!.flatMap((message) => message.content);
    const summarizedUses = summarizedBlocks.filter((block) => block.type === "tool_use");
    const summarizedResults = summarizedBlocks.filter((block) => block.type === "tool_result");
    expect(summarizedUses.map((block) => block.id)).toEqual(["call_tc_1", "call_tu_1"]);
    expect(summarizedResults.map((block) => block.tool_use_id)).toEqual(["call_tc_1", "call_tu_1"]);
    expect(live.records.some((record) => record.type === "compaction_mark")).toBe(true);
  });
});

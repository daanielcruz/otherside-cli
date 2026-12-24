import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildResumedSession } from "@/boot/startup-session.ts";
import { runWithPermissionResolver } from "@/engine/agents/agent-context.ts";
import { loadAndRegister } from "@/engine/agents/loader.ts";
import * as agentRegistry from "@/engine/agents/registry.ts";
import { clear as clearBackgroundTasks } from "@/engine/background/tasks/background.ts";
import type { Provider } from "@/engine/contract/types.ts";
import { _resetWireLatchesForTests } from "@/engine/providers/anthropic/testing.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { computeInterruptionResult } from "@/engine/queue/runtime/cancellation.ts";
import { runTurn } from "@/engine/queue/runtime/turn/loop.ts";
import type { TurnLoopHost } from "@/engine/queue/runtime/turn/types.ts";
import { queuedInputParts } from "@/engine/queue/runtime/turn-prompts.ts";
import { extractPastedImages } from "@/engine/queue/turn/input.ts";
import { createToolDispatchHandlers } from "@/engine/queue/turn/tool-dispatch-handlers.ts";
import { drainedUserRecord } from "@/engine/queue/turn/tui-observer.ts";
import {
  applyTokenBasedMicroCompact,
  MICRO_COMPACT_CLEARED_MESSAGE,
} from "@/engine/session/compact/micro.ts";
import {
  appendRecord,
  appendRecords,
  loadSessionForResume,
  nowIso,
  Session,
  shrinkToolResultRecord,
} from "@/engine/session/index.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import * as skillRegistry from "@/engine/skills/registry.ts";
import { cleanupConversationShells } from "@/engine/tools/builtins/background.ts";
import { BUILTINS } from "@/engine/tools/builtins/index.ts";
import { clearReadStateForScope, MAIN_SCOPE } from "@/engine/tools/builtins/read/state.ts";
import { clearDeferredAnnouncements } from "@/engine/tools/deferred.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { assembleProviderTurn, clearAssembledTurn } from "@/engine/translator/index.ts";
import { clearSessionOpening } from "@/engine/translator/opening.ts";
import generalPurpose from "@/harness/agents/generalist/AGENT.md" with { type: "text" };
import { makeQueue } from "@/harness/composer/queue.ts";
import { _setEnvInfoOverrideForTesting } from "@/harness/core/env-info.ts";
import { withHookContext } from "@/harness/reminders/prompt-submit-context.ts";
import { DEFAULT_CONFIG, type UserConfig } from "@/kernel/config/config.ts";
import { makeMacrotaskBatch } from "@/kernel/std/perf/macrotask-batch.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { AgentEvent, DrainedQueuedMessage, ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock, Message, ToolCall } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { canonicalize } from "@/kernel/storage/memory/walker.ts";
import { closeProtocolPeers, ProtocolPeer } from "@/modes/acp/__tests__/protocol-peer.ts";
import { createSessionBroker } from "@/modes/acp/session/broker.ts";
import { createPasteStore } from "@/store/paste-store/index.ts";
import { expandToContentBlocks } from "@/ui/input/paste/references.ts";

const ENV_KEYS = [
  "HOME",
  "OTHERSIDE_CONFIG_DIR",
  "OTHERSIDE_POLICY_DIR",
  "OTHERSIDE_SCRATCHPAD_DIR",
  "OTHERSIDE_TOOL_RESULTS_DIR",
  "OTHERSIDE_EPHEMERAL_SESSIONS_DIR",
  "OTHERSIDE_USE_BEDROCK",
  "OTHERSIDE_DISABLE_AUTO_MEMORY",
  "OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND",
  "OTHERSIDE_END_CONVERSATION",
] as const;

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const MINIMAL_PDF = [
  "%PDF-1.4",
  "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
  "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
  "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj",
  "xref",
  "0 4",
  "0000000000 65535 f ",
  "0000000009 00000 n ",
  "0000000058 00000 n ",
  "0000000115 00000 n ",
  "trailer << /Size 4 /Root 1 0 R >>",
  "startxref",
  "185",
  "%%EOF",
].join("\n");

let rootDir = "";
let projectDir = "";
let savedEnv: Map<string, string | undefined>;
let priorCwd = "";
let priorSkills: skillRegistry.SkillRegistrySnapshot;
let priorAgents: agentRegistry.AgentRegistrySnapshot;
const trackedSessions = new Set<string>();

beforeAll(() => {
  registerAllProviders();
  registerAllBuiltins();
});

beforeEach(() => {
  registerAllBuiltins();
  clearDeferredAnnouncements();
  clearReadStateForScope(MAIN_SCOPE);
  clearBackgroundTasks();

  priorSkills = skillRegistry.snapshot();
  skillRegistry.clear();
  skillRegistry.register({
    name: "demo-skill",
    description: "Demo skill for byte-identical resume testing.",
    whenToUse: "When testing skill replay.",
    aliases: [],
    argumentHint: "",
    context: "inline",
    body: "Follow demo skill instructions carefully.",
    source: "user",
    builtin: false,
    modelInvocable: true,
    userInvocable: true,
    authorModelLock: false,
  });

  priorAgents = agentRegistry.snapshot();
  agentRegistry.clear();
  loadAndRegister("general-purpose", generalPurpose);

  priorCwd = process.cwd();
  savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

  rootDir = canonicalize(mkdtempSync(join(tmpdir(), "otherside-byte-resume-")));
  projectDir = join(rootDir, "project");
  const homeDir = join(rootDir, "home");
  const configDir = join(rootDir, "config");
  const policyDir = join(rootDir, "policy");
  const scratchpadDir = join(rootDir, "scratchpad");
  const toolResultsDir = join(rootDir, "tool-results");
  const sessionsDir = join(rootDir, "sessions");
  for (const dir of [
    projectDir,
    homeDir,
    configDir,
    policyDir,
    scratchpadDir,
    toolResultsDir,
    sessionsDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  process.env.HOME = homeDir;
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  process.env.OTHERSIDE_POLICY_DIR = policyDir;
  process.env.OTHERSIDE_SCRATCHPAD_DIR = scratchpadDir;
  process.env.OTHERSIDE_TOOL_RESULTS_DIR = toolResultsDir;
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = sessionsDir;
  process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND = "1";
  process.env.OTHERSIDE_END_CONVERSATION = "1";
  delete process.env.OTHERSIDE_USE_BEDROCK;
  delete process.env.OTHERSIDE_DISABLE_AUTO_MEMORY;

  writeFileSync(
    join(configDir, "credentials.json"),
    JSON.stringify({
      anthropic: {
        accessToken: "fixture-access-token",
        refreshToken: "fixture-refresh-token",
        expiresAt: 1_800_000_000_000,
        accountUuid: "acct-fixture",
      },
    }),
  );

  _setEnvInfoOverrideForTesting({
    workspaceDir: projectDir,
    isGitRepo: true,
    platform: "darwin",
    osVersion: "Darwin 0.0.0",
    shell: "zsh",
  });
  process.chdir(projectDir);
});

afterEach(async () => {
  providers.removeOverride("anthropic");
  await closeProtocolPeers();
  clearDeferredAnnouncements();
  clearReadStateForScope(MAIN_SCOPE);
  clearBackgroundTasks();
  for (const sessionId of trackedSessions) {
    await cleanupConversationShells(sessionId);
    clearSessionOpening(sessionId);
    clearAssembledTurn(sessionId);
    clearReadStateForScope(sessionId);
  }
  trackedSessions.clear();
  _resetWireLatchesForTests();
  skillRegistry.replaceSnapshot(priorSkills);
  agentRegistry.replaceSnapshot(priorAgents);
  _setEnvInfoOverrideForTesting(null);
  process.chdir(priorCwd);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (rootDir !== "") removeScratch(rootDir);
});

type ScriptStep =
  | string
  | readonly ProviderEvent[]
  | ((callIndex: number, body: unknown) => readonly ProviderEvent[]);

interface LiveTurnDriver {
  session: Session;
  host: TurnLoopHost;
  config: UserConfig;
  sentBodies: unknown[];
  runUserTurn(
    text: string,
    opts?: {
      blocks?: ContentBlock[];
      additionalContext?: string[];
      pastedImages?: { id: number; data: string; mediaType: string }[];
      imagePasteIds?: number[];
    },
  ): Promise<void>;
  enqueueMidTurnInput(messages: DrainedQueuedMessage[]): void;
  setCancelOnToolStart(callId: string): void;
  setBackgroundOnToolStart(callId: string): void;
}

function createLiveTurnDriver(
  sessionId: string,
  script: readonly ScriptStep[],
  configOverrides: Partial<UserConfig> = {},
): LiveTurnDriver {
  trackedSessions.add(sessionId);
  const session = new Session(sessionId, projectDir);
  const config: UserConfig = {
    ...DEFAULT_CONFIG,
    defaultProvider: "anthropic",
    defaultModel: "claude-opus-5-5",
    multiProvider: false,
    memoryRecall: false,
    ...configOverrides,
  };
  const broker = createSessionBroker(config, [], {
    provider: "anthropic",
    model: "claude-opus-5-5",
  });
  broker.dispatch({ kind: "set_effort", effort: "high" });
  broker.dispatch({ kind: "set_permission_mode", mode: "yolo" });

  const sentBodies: unknown[] = [];
  let callIndex = 0;
  const realAnthropic = providers.get("anthropic");
  providers.register({
    ...realAnthropic,
    startStreamAttempt: (ctx, body) => {
      if (ctx.agentOwnerId !== undefined || ctx.isForkChild === true) {
        return {
          events: (async function* () {
            yield { kind: "message_start" as const, id: `sub-msg-${callIndex}` };
            yield {
              kind: "text_delta" as const,
              text: "Subagent finished checking the requested files and confirmed every invariant.",
            };
            yield { kind: "message_stop" as const, stop_reason: "stop" };
          })(),
          abort: () => {},
        };
      }
      const step = script[callIndex];
      const thisCall = callIndex;
      callIndex += 1;
      sentBodies.push(structuredClone(body));
      if (step === undefined) throw new Error(`Unexpected model request #${thisCall}`);
      const resolvedEvents: readonly ProviderEvent[] =
        typeof step === "function"
          ? step(thisCall, body)
          : typeof step === "string"
            ? [
                { kind: "text_delta", text: step },
                { kind: "message_stop", stop_reason: "stop" },
              ]
            : step;
      return {
        events: (async function* () {
          yield { kind: "message_start" as const, id: `msg-${thisCall}` };
          yield { kind: "usage" as const, inputTokens: 120, outputTokens: 30 };
          yield* resolvedEvents;
        })(),
        abort: () => {},
      };
    },
  } as Provider);

  let transcript: readonly TranscriptEntry[] = [];
  const transcriptBatch = makeMacrotaskBatch();
  const agentModelByCallIdRef = { current: new Map() };
  const activeToolsRef = { current: 0 };
  const forkActionRef = { current: new Map() };
  const currentAgentCallIdRef = { current: null as string | null };
  const turnHadVisibleOutputRef = { current: false };
  let cancelTargetCallId: string | null = null;
  let backgroundTargetCallId: string | null = null;
  let midTurnQueue: DrainedQueuedMessage[] = [];
  const recordedMessages = new WeakSet<Message>();

  const host: TurnLoopHost = {
    cancelled: false,
    currentTurnId: null,
    activeAbortController: null,
    activeToolAbortControllers: new Set(),
    injections: makeQueue(),
    deps: {
      session,
      broker,
      config,
    },
    compactState: {
      rapidRefillBreakerOpen: false,
      rapidRefillCount: 0,
      consecutiveCompactFailures: 0,
      turnsSinceLast: Number.POSITIVE_INFINITY,
      lastAutoCompactAttemptTurnId: null,
    },
    sessionAllowedToolPatterns: new Set(),
    pendingUserInputDrainer: async () => {
      if (midTurnQueue.length === 0) return [];
      const taken = midTurnQueue;
      midTurnQueue = [];
      await persistLatestAssistant();
      const parts = queuedInputParts(taken);
      const records = taken.map((msg, idx) => ({
        ...drainedUserRecord(msg, broker.read()),
        modelContent: parts[idx] ?? [],
      }));
      await appendRecords(session, records);
      return taken;
    },
    cancel: () => {
      host.cancelled = true;
      host.activeAbortController?.abort();
      for (const ctrl of host.activeToolAbortControllers) ctrl.abort();
    },
  };

  async function persistLatestAssistant(): Promise<TranscriptEntry[]> {
    const last = session.messages.findLast((m) => m.role === "assistant");
    if (!last || recordedMessages.has(last)) return [];
    recordedMessages.add(last);
    const textRuns = last.content.flatMap((b) =>
      b.type === "text" ? [{ text: b.text, ...(b.phase ? { phase: b.phase } : {}) }] : [],
    );
    const thoughts = last.content.filter((b) => b.type === "thinking");
    const thinking = thoughts.map((b) => b.text).join("");
    const signature = thoughts.map((b) => b.signature ?? "").join("");
    const usage = last.usage
      ? {
          input_tokens: last.usage.inputTokens,
          output_tokens: last.usage.outputTokens,
          thought_tokens: last.usage.thoughtTokens ?? 0,
          cache_creation_input_tokens: last.usage.cacheCreationInputTokens,
          cache_read_input_tokens: last.usage.cacheReadInputTokens,
          request_count: 1,
          ...(last.usage.contextTokens !== undefined
            ? { contextTokens: last.usage.contextTokens }
            : {}),
        }
      : undefined;
    if (textRuns.length === 0 && !thinking && !signature && !usage) return [];
    await appendRecord(session, {
      type: "assistant_message",
      ts: nowIso(),
      ...(last.id ? { uuid: last.id } : {}),
      content: textRuns.map((r) => r.text).join(""),
      ...(textRuns.length > 0 ? { textRuns } : {}),
      ...(thinking ? { thinking } : {}),
      ...(signature ? { thinkingSignature: signature } : {}),
      ...(usage ? { usage } : {}),
      provider: last.producedBy ?? "anthropic",
      model: last.producedModel ?? "claude-opus-5-5",
      ...(last.producedAccount ? { producedAccount: last.producedAccount } : {}),
    });
    return [];
  }

  const toolHandlers = createToolDispatchHandlers({
    session,
    producingRoute: () => ({ provider: "anthropic", model: "claude-opus-5-5" }),
    endThinkingStatus: () => {},
    setSpinnerMode: () => {},
    flushAssistant: persistLatestAssistant,
    setStreamingId: () => {},
    setTranscript: (updater) => {
      transcript = typeof updater === "function" ? updater(transcript) : updater;
    },
    getTranscriptEntries: () => transcript,
    transcriptBatch,
    setAgentBackgrounded: () => {},
    agentModelByCallIdRef,
    activeToolsRef,
    forkActionRef,
    currentAgentCallIdRef,
    turnHadVisibleOutputRef,
    agentBlockText: (_name, _id, input) => JSON.stringify(input ?? {}),
    askAnswerEntry: () => null,
    silentToolNames: new Set(),
    isStopped: () => host.cancelled,
    onToolRowOpened: () => {},
  });

  async function handleEvent(ev: AgentEvent): Promise<void> {
    if (ev.kind === "turn_end") {
      await persistLatestAssistant();
      return;
    }
    if (ev.kind === "tool_dispatch_start") {
      await toolHandlers.tool_dispatch_start?.(ev);
      if (cancelTargetCallId === ev.id) {
        cancelTargetCallId = null;
        host.cancel();
      }
      if (backgroundTargetCallId === ev.id) {
        const targetId = ev.id;
        backgroundTargetCallId = null;
        const bgControllers = await import("@/engine/background/tasks/background-controllers.ts");
        setTimeout(() => {
          bgControllers.get(targetId)?.signal("user");
        }, 30);
      }
      return;
    }
    if (ev.kind === "tool_dispatch_skipped") {
      await toolHandlers.tool_dispatch_skipped?.(ev);
      return;
    }
    if (ev.kind === "tool_dispatch_complete") {
      await toolHandlers.tool_dispatch_complete?.(ev);
      return;
    }
    if (ev.kind === "tool_dispatch_backgrounded") {
      toolHandlers.tool_dispatch_backgrounded?.(ev);
    }
  }

  return {
    session,
    host,
    config,
    sentBodies,
    enqueueMidTurnInput(messages) {
      midTurnQueue.push(...messages);
    },
    setCancelOnToolStart(callId) {
      cancelTargetCallId = callId;
    },
    setBackgroundOnToolStart(callId) {
      backgroundTargetCallId = callId;
    },
    async runUserTurn(text, opts = {}) {
      const submissionId = crypto.randomUUID();
      const baseBlocks = opts.blocks ?? [{ type: "text" as const, text }];
      const inlineImages = baseBlocks.filter((b) => b.type === "image");
      const turnBlocks = withHookContext(baseBlocks, opts.additionalContext ?? []);
      const matchesPlain =
        turnBlocks.length === 1 &&
        turnBlocks[0]?.type === "text" &&
        turnBlocks[0].text === text &&
        turnBlocks[0].reminder_type === undefined &&
        inlineImages.length === 0;
      await appendRecord(session, {
        type: "user_message",
        ts: nowIso(),
        submissionId,
        content: text,
        ...(matchesPlain ? {} : { modelContent: turnBlocks }),
        ...(opts.pastedImages?.length
          ? { pastedImages: opts.pastedImages, imagePasteIds: opts.imagePasteIds }
          : {}),
        ...(inlineImages.length > 0 ? { inlineImages } : {}),
        provider: "anthropic",
        model: "claude-opus-5-5",
        permissionMode: "yolo",
      });
      session.pendingUserSubmissionId = submissionId;
      await runWithPermissionResolver(
        async () => "allow",
        async () => {
          for await (const ev of runTurn(host, turnBlocks)) {
            await handleEvent(ev);
          }
        },
      );
    },
  };
}

function buildFollowUpBody(session: Session, config: UserConfig, promptText: string): unknown {
  _resetWireLatchesForTests();
  const provider = providers.get("anthropic");
  const ctx: RequestContext = {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "high",
    permissionMode: "yolo",
    sessionId: session.id,
    cwd: session.cwd,
    agentic: true,
  };
  const messages: Message[] = [
    ...session.messages,
    { role: "user", id: "final-check-sub", content: [{ type: "text", text: promptText }] },
  ];
  const turn = assembleProviderTurn({
    ctx,
    provider,
    messages,
    injections: makeQueue(),
    config,
  });
  return provider.translateRequest(ctx, turn.messages, turn.tools);
}

async function resumeInFreshSessionState(
  sessionId: string,
  cwd: string,
  config: UserConfig,
): Promise<Session> {
  clearSessionOpening(sessionId);
  clearAssembledTurn(sessionId);
  clearDeferredAnnouncements();
  clearReadStateForScope(MAIN_SCOPE);
  clearReadStateForScope(sessionId);

  const loaded = await loadSessionForResume(sessionId, cwd);
  const broker = createSessionBroker(config, [], {
    provider: "anthropic",
    model: "claude-opus-5-5",
  });
  broker.dispatch({ kind: "set_effort", effort: "high" });
  broker.dispatch({ kind: "set_permission_mode", mode: "yolo" });
  const { session } = await buildResumedSession({
    effectiveResumeId: sessionId,
    resumeRecords: loaded.records,
    resumeRecordsArePartial: loaded.recordsArePartial,
    resumeModelRecords: loaded.modelRecords,
    resumeUsageRecords: loaded.usageRecords,
    chainHead: loaded.chainHead,
    resumeCwd: loaded.cwd,
    resumePreservedImageLedger: loaded.preservedImageLedger,
    isResume: true,
    broker,
    cfg: config,
    isPrint: true,
    cwd,
  });
  return session;
}

function toolCallsStep(calls: readonly ToolCall[]): readonly ProviderEvent[] {
  return [
    ...calls.map(
      (call): ProviderEvent => ({
        kind: "tool_call_complete",
        id: call.id,
        name: call.name,
        input: call.input,
      }),
    ),
    { kind: "message_stop", stop_reason: "tool_calls" },
  ];
}

describe("byte-identical resume across every message and tool-result kind", () => {
  it("reproduces identical whole request bodies across every built-in tool (successes and failures), ToolSearch 1/3/4/5 loads, and Agent reports", async () => {
    writeFileSync(join(projectDir, "OTHERSIDE.md"), "Workspace rule one.");
    const sampleTxt = join(projectDir, "sample.txt");
    writeFileSync(sampleTxt, "alpha line\nbeta line\ngamma line\n");
    const notebookFile = join(projectDir, "single.ipynb");
    writeFileSync(
      notebookFile,
      JSON.stringify({
        cells: [
          {
            cell_type: "code",
            source: ["x = 1\n"],
            outputs: [{ output_type: "stream", name: "stdout", text: ["1\n"] }],
          },
        ],
        metadata: {},
        nbformat: 4,
        nbformat_minor: 5,
      }),
    );
    const nestedDir = join(projectDir, "packages", "sub");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(nestedDir, "OTHERSIDE.md"), "Nested package rule.");
    writeFileSync(join(nestedDir, "mod.ts"), "export const value = 42;\n");

    const allBuiltinNames = new Set(BUILTINS.map((handler) => handler.schema.name));
    const exercisedTools = new Set<string>();
    const call = (id: string, name: string, input: Record<string, unknown>): ToolCall => {
      exercisedTools.add(name);
      return { id, name, input };
    };

    const searchLoadsBatch: ToolCall[] = [
      call("ts-1", "ToolSearch", { query: "select:NotebookEdit" }),
      call("ts-3", "ToolSearch", { query: "select:CronCreate,CronList,CronDelete" }),
      call("ts-4", "ToolSearch", {
        query: "select:WebFetch,Monitor,TaskStop,SendMessage",
      }),
      call("ts-5", "ToolSearch", {
        query: "select:EnterWorktree,ExitWorktree,AnalyzeAudio",
      }),
      call("ts-miss", "ToolSearch", { query: "nonexistent_capability_xyz_999" }),
    ];

    const coreSuccessAndFailBatch: ToolCall[] = [
      call("bash-ok", "Bash", { command: "printf 'hello-bash'", description: "Print greeting" }),
      call("bash-fail", "Bash", { command: "exit 7", description: "Exit non-zero" }),
      call("read-ok", "Read", { file_path: sampleTxt }),
      call("read-nested", "Read", { file_path: join(nestedDir, "mod.ts") }),
      call("read-ipynb", "Read", { file_path: notebookFile }),
      call("read-fail", "Read", { file_path: join(projectDir, "missing-file.txt") }),
      call("edit-ok", "Edit", {
        file_path: sampleTxt,
        old_string: "beta line",
        new_string: "beta updated",
      }),
      call("edit-fail", "Edit", {
        file_path: sampleTxt,
        old_string: "not-in-file",
        new_string: "noop",
      }),
      call("write-ok", "Write", {
        file_path: join(projectDir, "created.txt"),
        content: "created body\n",
      }),
      call("write-fail", "Write", { file_path: projectDir, content: "cannot overwrite dir" }),
      call("nb-ok", "NotebookEdit", {
        notebook_path: notebookFile,
        new_source: "x = 2\n",
        edit_mode: "replace",
      }),
      call("nb-fail", "NotebookEdit", {
        notebook_path: join(projectDir, "missing.ipynb"),
        new_source: "x = 3",
      }),
      call("agent-ok", "Agent", {
        description: "Inspect files",
        prompt: "Check sample.txt invariants.",
      }),
      call("agent-fail", "Agent", { description: "Missing prompt", prompt: "" }),
      call("skill-ok", "Skill", { skill: "demo-skill" }),
      call("skill-fail", "Skill", { skill: "nonexistent-skill" }),
    ];

    const remainingBuiltinsBatch: ToolCall[] = [
      call("rf-fail", "ReportFindings", {}),
      call("sm-fail", "SendMessage", { to: "missing-agent", message: "ping" }),
      call("la-ok", "ListAgents", {}),
      call("wf-fail", "WebFetch", { url: "not-a-valid-url", prompt: "summarize" }),
      call("ws-fail", "WebSearch", {}),
      call("wk-fail", "Workflow", { name: "missing-workflow" }),
      call("tk-fail", "TaskStop", { task_id: "missing-task" }),
      call("mon-fail", "Monitor", {}),
      call("cc-fail", "CronCreate", {}),
      call("cl-ok", "CronList", {}),
      call("cd-fail", "CronDelete", { id: "missing-cron" }),
      call("ec-fail", "EndConversation", { reason: 123 as unknown as string }),
      call("pg-ok", "PauseGoal", { reason: "test check" }),
      call("gg-ok", "GetGoal", {}),
      call("ew-fail", "EnterWorktree", { path: join(projectDir, "no-such-wt") }),
      call("xw-fail", "ExitWorktree", { action: "keep" }),
      call("aq-fail", "AskUserQuestion", {}),
      call("lsp-fail", "LSP", {
        operation: "hover",
        filePath: sampleTxt,
        line: 1,
        character: 1,
      }),
      call("lmr-ok", "ListMcpResourcesTool", {}),
      call("rmd-fail", "ReadMcpResourceDirTool", {}),
      call("rmr-fail", "ReadMcpResourceTool", { server: "none", uri: "file:///none" }),
      call("wait-ok", " wait".trim() && " WaitForMcpServers".trim() ? MISSING_MCP_NAME() : "", {}),
      call("so-ok", "StructuredOutput", { status: "ok" }),
      call("sw-fail", "ScheduleWakeup", {}),
      call("gi-fail", "GenerateImage", {}),
      call("aa-fail", "AnalyzeAudio", { file_path: join(projectDir, "missing.wav") }),
      call("cu-fail", "ComputerUse", {}),
    ];

    expect(exercisedTools).toEqual(allBuiltinNames);

    const sessionId = `all-builtins-${crypto.randomUUID()}`;
    const driver = createLiveTurnDriver(sessionId, [
      toolCallsStep(searchLoadsBatch),
      toolCallsStep(coreSuccessAndFailBatch),
      toolCallsStep(remainingBuiltinsBatch),
      "All built-in tool checks completed.",
    ]);

    await driver.runUserTurn("Run every built-in tool check.");

    const liveNextBody = buildFollowUpBody(
      driver.session,
      driver.config,
      "Verify state after all tools.",
    );
    const resumedSession = await resumeInFreshSessionState(sessionId, projectDir, driver.config);
    const resumedNextBody = buildFollowUpBody(
      resumedSession,
      driver.config,
      "Verify state after all tools.",
    );

    expect(resumedNextBody).toEqual(liveNextBody);
    expect(JSON.stringify(resumedNextBody)).toBe(JSON.stringify(liveNextBody));
  }, 15_000);

  it("reproduces identical whole request bodies for images, PDFs, notebooks with plots, large cut outputs, microcompaction, backgrounded Bash, hooks adding text, queued input, and interruptions", async () => {
    writeFileSync(join(projectDir, "OTHERSIDE.md"), "Media and hooks workspace rule.");
    const pngPath = join(projectDir, "pixel.png");
    writeFileSync(pngPath, Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"));
    const pdfPath = join(projectDir, "doc.pdf");
    writeFileSync(pdfPath, MINIMAL_PDF);
    const plotNotebookPath = join(projectDir, "plot.ipynb");
    writeFileSync(
      plotNotebookPath,
      JSON.stringify({
        cells: [
          {
            cell_type: "code",
            source: ["plot()\n"],
            outputs: [
              {
                output_type: "display_data",
                data: { "image/png": ONE_PIXEL_PNG_BASE64, "text/plain": ["<Figure>"] },
                metadata: {},
              },
            ],
          },
        ],
        metadata: {},
        nbformat: 4,
        nbformat_minor: 5,
      }),
    );

    const preHookScript = join(rootDir, "pre-hook.sh");
    writeFileSync(
      preHookScript,
      '#!/bin/sh\necho "Blocked write to protected.txt by policy" >&2\nexit 2\n',
    );
    chmodSync(preHookScript, 0o755);

    const postHookScript = join(rootDir, "post-hook.sh");
    writeFileSync(
      postHookScript,
      '#!/bin/sh\necho "Post-hook lint warning: check formatting" >&2\nexit 2\n',
    );
    chmodSync(postHookScript, 0o755);

    const stopHookFlag = join(rootDir, "stop-once.flag");
    writeFileSync(stopHookFlag, "block");
    const stopHookScript = join(rootDir, "stop-hook.sh");
    writeFileSync(
      stopHookScript,
      `#!/bin/sh\nif [ -f "${stopHookFlag}" ]; then\n  rm "${stopHookFlag}"\n  echo "Run one final verification before stopping" >&2\n  exit 2\nfi\nexit 0\n`,
    );
    chmodSync(stopHookScript, 0o755);

    const sessionId = `rich-matrix-${crypto.randomUUID()}`;
    const pasteStore = createPasteStore(sessionId);
    const pasteId = pasteStore.add({
      type: "image",
      content: ONE_PIXEL_PNG_BASE64,
      mediaType: "image/png",
    });
    const promptWithImage = `Inspect [Image #${pasteId}] alongside the files.`;
    const expandedPrompt = expandToContentBlocks(promptWithImage, pasteStore, sessionId);
    const extractedImages = extractPastedImages(promptWithImage, pasteStore);

    const driver = createLiveTurnDriver(
      sessionId,
      [
        toolCallsStep([
          { id: "media-png", name: "Read", input: { file_path: pngPath } },
          { id: "media-pdf", name: "Read", input: { file_path: pdfPath } },
          { id: "media-ipynb", name: "Read", input: { file_path: plotNotebookPath } },
          {
            id: "pre-blocked",
            name: "Write",
            input: { file_path: join(projectDir, "protected.txt"), content: "secret" },
          },
          { id: "ts-post-hook", name: "ToolSearch", input: { query: "select:WebFetch" } },
        ]),
        toolCallsStep([
          {
            id: "bash-large",
            name: "Bash",
            input: {
              command: "python3 -c 'print(\"L\" * 35000)'",
              description: "Generate large stdout",
            },
          },
          {
            id: "bash-user-bg",
            name: "Bash",
            input: { command: "sleep 0.4", description: "Short sleep to background" },
          },
        ]),
        "Initial summary before stop hook blocks.",
        "Final verified answer after stop hook feedback.",
        toolCallsStep([
          {
            id: "int-1",
            name: "Write",
            input: { file_path: join(projectDir, "seq1.txt"), content: "one" },
          },
          {
            id: "int-2",
            name: "Write",
            input: { file_path: join(projectDir, "seq2.txt"), content: "two" },
          },
        ]),
      ],
      {
        hooks: {
          preToolUse: [{ matcher: "Write", command: preHookScript }],
          postToolUse: [{ matcher: "Read|ToolSearch", command: postHookScript }],
          stop: [{ matcher: "*", command: stopHookScript }],
        },
      },
    );

    driver.setBackgroundOnToolStart("bash-user-bg");
    driver.enqueueMidTurnInput([
      {
        text: "Also check the large output summary.",
        queueId: "q-mid-1",
        blocks: [{ type: "text", text: "Also check the large output summary." }],
        hookContext: ["Queued prompt screened by hook."],
      },
    ]);

    await driver.runUserTurn(expandedPrompt.text, {
      blocks: expandedPrompt.blocks,
      additionalContext: ["Initial prompt screened by hook."],
      pastedImages: extractedImages.pastedImages,
      imagePasteIds: extractedImages.imagePasteIds,
    });

    const microOutcome = applyTokenBasedMicroCompact({
      messages: driver.session.messages,
      usedTokens: 190_000,
      threshold: 200_000,
      config: { enabled: true, mode: "token", keepRecent: 1, triggerRatio: 0.5 },
    });
    expect(microOutcome?.clearedToolUseIds).toContain("media-png");
    for (const clearedId of microOutcome?.clearedToolUseIds ?? []) {
      await appendRecord(driver.session, {
        type: "content_replacement",
        ts: nowIso(),
        kind: "tool-result",
        toolUseId: clearedId,
        replacement: MICRO_COMPACT_CLEARED_MESSAGE,
      });
      shrinkToolResultRecord(driver.session, clearedId, MICRO_COMPACT_CLEARED_MESSAGE);
    }

    driver.host.deps.config = { ...driver.config, hooks: {} };
    driver.setCancelOnToolStart("int-1");
    await driver.runUserTurn("Start two sequential writes and cancel.");
    driver.host.cancelled = false;

    const interruption = computeInterruptionResult({
      entries: [],
      partialText: "Partial reply before user hit escape",
      committedLen: 0,
      streamingId: "stream-part",
      currentTurnUserId: "u-part",
      showFeedback: true,
      partialIdFallback: "stream-part",
      interruptId: "sys-int",
      provider: "anthropic",
      model: "claude-opus-5-5",
      nowIso: nowIso(),
    });
    if (interruption.assistantMessageToPush) {
      driver.session.messages.push(interruption.assistantMessageToPush);
    }
    if (interruption.assistantRecordToAppend) {
      await appendRecord(driver.session, interruption.assistantRecordToAppend);
    }
    if (interruption.userMessageToPush) {
      driver.session.messages.push(interruption.userMessageToPush);
    }
    if (interruption.userRecordToAppend) {
      await appendRecord(driver.session, interruption.userRecordToAppend);
    }

    const liveFinalBody = buildFollowUpBody(
      driver.session,
      driver.host.deps.config,
      "Continue from everything recorded so far.",
    );
    const resumedSession = await resumeInFreshSessionState(
      sessionId,
      projectDir,
      driver.host.deps.config,
    );
    const resumedFinalBody = buildFollowUpBody(
      resumedSession,
      driver.host.deps.config,
      "Continue from everything recorded so far.",
    );

    expect(resumedFinalBody).toEqual(liveFinalBody);
    expect(JSON.stringify(resumedFinalBody)).toBe(JSON.stringify(liveFinalBody));
  }, 15_000);

  it("matches whole request bodies across a real child process restart with tool results, images, and hooks", async () => {
    const postHookScript = join(rootDir, "acp-post-hook.sh");
    writeFileSync(postHookScript, '#!/bin/sh\necho "ACP post-tool note" >&2\nexit 2\n');
    chmodSync(postHookScript, 0o755);

    const peerEnv = {
      OTHERSIDE_POLICY_DIR: join(rootDir, "policy"),
      OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND: "1",
    };
    const peerConfig = {
      hooks: {
        postToolUse: [{ matcher: "Read", command: postHookScript }],
      },
    };
    const peer = new ProtocolPeer(peerConfig, peerEnv, undefined, projectDir);
    writeFileSync(join(peer.cwd, "OTHERSIDE.md"), "Child process replay contract.");
    writeFileSync(join(peer.cwd, "boundary.txt"), "replay payload");

    await peer.initialize(2);
    const sessionId = await peer.session();
    await peer.result("session/set_mode", { sessionId, modeId: "yolo" });

    const start = peer.frames.length;
    const firstResp = await peer.prompt(sessionId, "replay-multiple");
    expect(firstResp.error).toBeUndefined();
    await peer.wait(
      (frame) =>
        peer.frames.indexOf(frame) >= start &&
        frame.method === "session/update" &&
        isRecord(frame.params) &&
        frame.params.sessionId === sessionId &&
        isRecord(frame.params.update) &&
        frame.params.update.sessionUpdate === "state_update" &&
        frame.params.update.state === "idle",
    );
    await peer.wait(() => peer.providerRequests.filter((r) => isRecord(r.body)).length === 3);

    const relTranscript = readdirSync(peer.root, { recursive: true, encoding: "utf8" }).find((p) =>
      p.endsWith(`${sessionId}.jsonl`),
    );
    if (!relTranscript) throw new Error("Missing child transcript");
    const fullTranscript = join(peer.root, relTranscript);
    const checkpoint = readFileSync(fullTranscript, "utf8");

    const liveStart = peer.frames.length;
    await peer.prompt(sessionId, "hello");
    await peer.wait(
      (frame) =>
        peer.frames.indexOf(frame) >= liveStart &&
        frame.method === "session/update" &&
        isRecord(frame.params) &&
        frame.params.sessionId === sessionId &&
        isRecord(frame.params.update) &&
        frame.params.update.sessionUpdate === "state_update" &&
        frame.params.update.state === "idle",
    );
    const liveFollowUp = peer.providerRequests.filter((r) => isRecord(r.body)).at(-1);
    await peer.close(true);

    writeFileSync(fullTranscript, checkpoint);
    const resumedPeer = new ProtocolPeer(peerConfig, peerEnv, peer.root, projectDir);
    await resumedPeer.initialize(2);
    await resumedPeer.result("session/load", {
      sessionId,
      cwd: resumedPeer.cwd,
      mcpServers: [],
    });
    const resumeStart = resumedPeer.frames.length;
    await resumedPeer.prompt(sessionId, "hello");
    await resumedPeer.wait(
      (frame) =>
        resumedPeer.frames.indexOf(frame) >= resumeStart &&
        frame.method === "session/update" &&
        isRecord(frame.params) &&
        frame.params.sessionId === sessionId &&
        isRecord(frame.params.update) &&
        frame.params.update.sessionUpdate === "state_update" &&
        frame.params.update.state === "idle",
    );
    const resumedFollowUp = resumedPeer.providerRequests.find((r) => isRecord(r.body));

    expect(resumedFollowUp?.harness).toEqual(liveFollowUp?.harness);
    expect(resumedFollowUp?.tools).toEqual(liveFollowUp?.tools);
    expect(resumedFollowUp?.body).toEqual(liveFollowUp?.body);
    expect(JSON.stringify(resumedFollowUp?.body)).toBe(JSON.stringify(liveFollowUp?.body));
    await resumedPeer.close();
  }, 15_000);
});

function MISSING_MCP_NAME(): string {
  const waiter = BUILTINS.find((h) => h.schema.name.toLowerCase().includes("wait"));
  if (!waiter) throw new Error("Missing MCP waiter builtin");
  return waiter.schema.name;
}

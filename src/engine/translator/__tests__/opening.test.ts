import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Provider } from "@/engine/contract/types.ts";
import { _resetWireLatchesForTests } from "@/engine/providers/anthropic/_infra/wire-latches.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { afterCompactionBoundary } from "@/engine/queue/runtime/compact/support.ts";
import { askSideQuestion } from "@/engine/queue/runtime/side-question.ts";
import { summarizeConversation } from "@/engine/session/compact/summary.ts";
import { cleanupSessionHeapState } from "@/engine/session/finalize.ts";
import { Session } from "@/engine/session/record/index.ts";
import { relocateSession } from "@/engine/session/relocate-cwd.ts";
import * as skillRegistry from "@/engine/skills/registry.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import {
  assembleProviderTurn,
  clearAssembledTurn,
  clearSessionOpening,
} from "@/engine/translator/index.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import { _setEnvInfoOverrideForTesting } from "@/harness/core/env-info.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { autoMemEntrypoint } from "@/kernel/storage/memory/entrypoint.ts";
import { canonicalize } from "@/kernel/storage/memory/walker.ts";

const ENV_KEYS = [
  "HOME",
  "OTHERSIDE_CONFIG_DIR",
  "OTHERSIDE_POLICY_DIR",
  "OTHERSIDE_SCRATCHPAD_DIR",
  "OTHERSIDE_USE_BEDROCK",
  "OTHERSIDE_DISABLE_AUTO_MEMORY",
] as const;

interface WireBody {
  system: unknown[];
  tools: unknown[];
  messages: { role: string; content: unknown }[];
}

let rootDir = "";
let projectDir = "";
let secondProjectDir = "";
let savedEnv: Map<string, string | undefined>;
let priorCwd = "";
let priorSkills: skillRegistry.SkillRegistrySnapshot;
const activeSessions = new Set<string>();

beforeAll(() => {
  registerAllProviders();
  registerAllBuiltins();
});

beforeEach(() => {
  priorSkills = skillRegistry.snapshot();
  skillRegistry.clear();
  priorCwd = process.cwd();
  savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

  rootDir = canonicalize(mkdtempSync(join(tmpdir(), "otherside-opening-")));
  projectDir = join(rootDir, "project");
  secondProjectDir = join(rootDir, "project-two");
  const homeDir = join(rootDir, "home");
  const configDir = join(rootDir, "config");
  const policyDir = join(rootDir, "policy");
  const scratchpadDir = join(rootDir, "scratchpad");
  for (const dir of [projectDir, secondProjectDir, homeDir, configDir, policyDir, scratchpadDir]) {
    mkdirSync(dir, { recursive: true });
  }

  process.env.HOME = homeDir;
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  process.env.OTHERSIDE_POLICY_DIR = policyDir;
  process.env.OTHERSIDE_SCRATCHPAD_DIR = scratchpadDir;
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

afterEach(() => {
  providers.removeOverride("anthropic");
  for (const sessionId of activeSessions) {
    clearSessionOpening(sessionId);
    clearAssembledTurn(sessionId);
  }
  activeSessions.clear();
  _resetWireLatchesForTests();
  skillRegistry.replaceSnapshot(priorSkills);
  _setEnvInfoOverrideForTesting(null);
  process.chdir(priorCwd);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (rootDir !== "") removeScratch(rootDir);
});

function withoutBreakpoints(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutBreakpoints);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "cache_control" && key !== "labels")
      .map(([key, entry]) => [
        key,
        key === "content" && typeof entry === "string"
          ? [{ text: entry, type: "text" }]
          : withoutBreakpoints(entry),
      ]),
  );
}

function makeSessionId(prefix = "opening"): string {
  const id = `${prefix}-${crypto.randomUUID()}`;
  activeSessions.add(id);
  return id;
}

function makeContext(sessionId: string, overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "high",
    permissionMode: "default",
    sessionId,
    cwd: projectDir,
    agentic: true,
    ...overrides,
  };
}

function buildBody(
  ctx: RequestContext,
  messages: Message[],
  seed: { currentDate?: string; gitStatus?: string } = {},
): WireBody {
  const provider = providers.get(ctx.provider);
  const turn = assembleProviderTurn({
    ctx,
    provider,
    messages,
    injections: makeQueue(),
    config: { ...DEFAULT_CONFIG, multiProvider: false },
    ...seed,
  });
  return provider.translateRequest(ctx, turn.messages, turn.tools) as WireBody;
}

function captureAnthropicRequests(replyText: string): WireBody[] {
  const captured: WireBody[] = [];
  const real = providers.get("anthropic");
  providers.register({
    ...real,
    startStreamAttempt: (_ctx, body) => {
      captured.push(body as WireBody);
      return {
        events: (async function* () {
          yield { kind: "message_start" as const, id: "msg-fixture" };
          yield { kind: "text_delta" as const, text: replyText };
          yield { kind: "message_stop" as const, stop_reason: "stop" };
        })(),
        abort: () => {},
      };
    },
  } as Provider);
  return captured;
}

describe("conversation opening stability", () => {
  it("keeps whole request bodies and opening messages identical after instruction, memory, date, and git status drift", () => {
    const sessionId = makeSessionId();
    const instructionsPath = join(projectDir, "OTHERSIDE.md");
    const memoryPath = autoMemEntrypoint(projectDir);
    mkdirSync(join(memoryPath, ".."), { recursive: true });
    writeFileSync(instructionsPath, "Follow rule alpha.");
    writeFileSync(memoryPath, "Index note one.");

    const firstHistory: Message[] = [
      { role: "user", content: [{ type: "text", text: "Explain the layout." }] },
    ];
    const first = buildBody(makeContext(sessionId), firstHistory, {
      currentDate: "2026-06-01",
      gitStatus: "Current branch: main\n\nStatus:\n(clean)",
    });

    writeFileSync(instructionsPath, "Follow rule beta instead.");
    writeFileSync(memoryPath, "Index note two.");

    const repeated = buildBody(makeContext(sessionId), firstHistory, {
      currentDate: "2026-06-02",
    });
    expect(repeated).toEqual(first);

    const secondHistory: Message[] = [
      ...firstHistory,
      {
        role: "assistant",
        content: [{ type: "text", text: "Checking the layout." }],
        producedBy: "anthropic",
        producedModel: "claude-opus-5-5",
      },
      { role: "user", content: [{ type: "text", text: "Continue." }] },
    ];
    const second = buildBody(makeContext(sessionId), secondHistory, {
      currentDate: "2026-06-02",
    });

    expect(withoutBreakpoints(second.system)).toEqual(withoutBreakpoints(first.system));
    expect(second.tools).toEqual(first.tools);
    expect(withoutBreakpoints(second.messages.slice(0, first.messages.length))).toEqual(
      withoutBreakpoints(first.messages),
    );
  });

  it("sends compaction summary and side-question fallback requests with the same opening prefix", async () => {
    const sessionId = makeSessionId("opening-callers");
    const instructionsPath = join(projectDir, "OTHERSIDE.md");
    writeFileSync(instructionsPath, "Original project rule.");

    const history: Message[] = [
      { role: "user", content: [{ type: "text", text: "Inspect the parser." }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "Parser inspected." }],
        producedBy: "anthropic",
        producedModel: "claude-opus-5-5",
      },
    ];
    const ctx = makeContext(sessionId);
    const provider = providers.get("anthropic");
    const mainTurn = assembleProviderTurn({
      ctx,
      provider,
      messages: history,
      injections: makeQueue(),
      config: { ...DEFAULT_CONFIG, multiProvider: false },
      currentDate: "2026-06-01",
      gitStatus: "Current branch: main\n\nStatus:\n(clean)",
    });
    const mainBody = provider.translateRequest(ctx, mainTurn.messages, mainTurn.tools) as WireBody;

    writeFileSync(instructionsPath, "Edited project rule.");
    clearAssembledTurn(sessionId);

    const captured = captureAnthropicRequests(
      "<summary>Captured full summary text with enough characters to satisfy validation.</summary>",
    );

    await summarizeConversation(ctx, history, mainTurn.tools);
    const controller = new AbortController();
    await askSideQuestion({
      question: "What did you inspect?",
      ctx,
      parentSessionId: sessionId,
      parentMessages: history,
      config: { ...DEFAULT_CONFIG, multiProvider: false },
      history: [],
      signal: controller.signal,
    });

    expect(captured).toHaveLength(2);
    for (const downstream of captured) {
      expect(withoutBreakpoints(downstream.system)).toEqual(withoutBreakpoints(mainBody.system));
      expect(withoutBreakpoints(downstream.messages.slice(0, mainBody.messages.length))).toEqual(
        withoutBreakpoints(mainBody.messages),
      );
    }
  });

  it("makes a new opening on folder relocation, completed compaction, and session cleanup", async () => {
    const sessionId = makeSessionId("opening-reset");
    const firstInstructions = join(projectDir, "OTHERSIDE.md");
    const secondInstructions = join(secondProjectDir, "OTHERSIDE.md");
    writeFileSync(firstInstructions, "Rule v1.");
    writeFileSync(secondInstructions, "Second folder rule.");

    const history: Message[] = [{ role: "user", content: [{ type: "text", text: "Start." }] }];
    const initial = buildBody(makeContext(sessionId), history, {
      currentDate: "2026-06-01",
      gitStatus: "Branch: one",
    });
    expect(JSON.stringify(initial.messages)).toContain("Rule v1.");
    expect(JSON.stringify(initial.messages)).toContain("Branch: one");

    writeFileSync(firstInstructions, "Rule v2 after compact.");
    const session = new Session(sessionId, projectDir);
    afterCompactionBoundary(session);

    const afterCompact = buildBody(makeContext(sessionId), history, {
      currentDate: "2026-06-03",
      gitStatus: "Branch: two",
    });
    expect(JSON.stringify(afterCompact.messages)).toContain("Rule v2 after compact.");
    expect(JSON.stringify(afterCompact.messages)).toContain("Branch: two");
    expect(JSON.stringify(afterCompact.messages)).toContain("2026-06-03");

    await relocateSession(session, secondProjectDir, "cd_command");
    const afterRelocate = buildBody(makeContext(sessionId, { cwd: session.cwd }), history, {
      currentDate: "2026-06-04",
      gitStatus: "Branch: relocated",
    });
    expect(JSON.stringify(afterRelocate.messages)).toContain("Second folder rule.");
    expect(JSON.stringify(afterRelocate.messages)).toContain("Branch: relocated");

    writeFileSync(secondInstructions, "Second folder rule after clear.");
    cleanupSessionHeapState(sessionId, session.storageCwd);
    const afterClear = buildBody(makeContext(sessionId, { cwd: secondProjectDir }), history, {
      currentDate: "2026-06-05",
      gitStatus: "Branch: cleared",
    });
    expect(JSON.stringify(afterClear.messages)).toContain("Second folder rule after clear.");
    expect(JSON.stringify(afterClear.messages)).toContain("Branch: cleared");
  });

  it("leaves agent and fork turn assembly untouched by the session opening store", () => {
    const sessionId = makeSessionId("opening-subagent");
    const instructionsPath = join(projectDir, "OTHERSIDE.md");
    writeFileSync(instructionsPath, "Parent opening rule.");

    const history: Message[] = [{ role: "user", content: [{ type: "text", text: "Check." }] }];
    const parentFirst = buildBody(makeContext(sessionId), history, {
      currentDate: "2026-06-01",
      gitStatus: "Parent git status",
    });

    writeFileSync(instructionsPath, "Edited on disk while open.");
    const subagentTurn = buildBody(
      makeContext(sessionId, { agentOwnerId: "agent-1", isForkChild: true }),
      history,
      {
        currentDate: "2026-06-02",
        gitStatus: "Subagent git status",
      },
    );
    expect(JSON.stringify(subagentTurn.messages)).toContain("Edited on disk while open.");
    expect(JSON.stringify(subagentTurn.messages)).toContain("Subagent git status");

    const parentSecond = buildBody(makeContext(sessionId), history, {
      currentDate: "2026-06-09",
    });
    expect(parentSecond).toEqual(parentFirst);
  });
});

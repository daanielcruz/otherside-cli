import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as agentRegistry from "@/engine/agents/registry.ts";
import { _resetWireLatchesForTests } from "@/engine/providers/anthropic/_infra/wire-latches.ts";
import { applyCchAttestation } from "@/engine/providers/anthropic/cch.ts";
import { resetQuotaRefreshMetaForTests } from "@/engine/providers/quota-refresh.ts";
import * as providers from "@/engine/providers/registry.ts";
import { announceAvailability, sessionAvailability } from "@/engine/session/availability/index.ts";
import * as skillRegistry from "@/engine/skills/registry.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import {
  assembleProviderTurn,
  clearSessionOpening,
  type ProviderToolDeclaration,
  providerToolDeclarations,
} from "@/engine/translator/index.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import { _setEnvInfoOverrideForTesting } from "@/harness/core/env-info.ts";
import { _setMemoryDirOverrideForTesting } from "@/harness/core/memory-guidance/memory-guidance.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

let scratchDir: string | undefined;
let priorCwd: string;
let priorConfigDir: string | undefined;
let priorScratchpadDir: string | undefined;
let priorSkills: skillRegistry.SkillRegistrySnapshot;
let priorAgents: agentRegistry.AgentRegistrySnapshot;

beforeEach(() => {
  priorSkills = skillRegistry.snapshot();
  skillRegistry.clear();
  priorAgents = agentRegistry.snapshot();
  agentRegistry.clear();
  priorCwd = process.cwd();
  priorConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  priorScratchpadDir = process.env.OTHERSIDE_SCRATCHPAD_DIR;
  process.env.OTHERSIDE_SCRATCHPAD_DIR = "/tmp/otherside-fixture/scratchpad";
  _setEnvInfoOverrideForTesting({
    workspaceDir: "/workspace/project",
    isGitRepo: false,
    platform: "darwin",
    osVersion: "Darwin 0.0.0",
    shell: "bash",
  });
  _setMemoryDirOverrideForTesting("/workspace/fixture/memory");
  registerAllBuiltins();

  // Rooted in the system temp dir, never in an inherited config dir: the suite
  // shares one process, so a config dir another file set is owned by that file
  // and can be removed while this one is still inside it — which fails the
  // chdir below instead of the assertion under test.
  scratchDir = mkdtempSync(join(tmpdir(), "otherside-b09-scratch-"));
  process.env.OTHERSIDE_CONFIG_DIR = scratchDir;

  const fakeCredentials = {
    anthropic: {
      accessToken: "fake-anthropic-token",
      refreshToken: "fake-anthropic-refresh",
      expiresAt: 1_800_000_000_000,
      accountUuid: "acct-fixture",
    },
    codex: {
      accessToken: "fake-codex-token",
      refreshToken: "fake-codex-refresh",
      expiresAt: 1_800_000_000_000,
      accountId: "codex-account-fixture",
    },
    antigravity: {
      accessToken: "fake-antigravity-token",
      refreshToken: "fake-antigravity-refresh",
      expiresAt: 1_800_000_000_000,
    },
    zai: {
      zcodeJwtToken: "fake-glm-zcode-token",
      zaiAccessToken: "fake-glm-zai-token",
      expiresAt: 1_800_000_000_000,
      user: {
        user_id: "glm-user-fixture",
      },
    },
  };
  writeFileSync(join(scratchDir, "credentials.json"), JSON.stringify(fakeCredentials));
});

afterEach(() => {
  clearSessionOpening(ctx.sessionId);
  skillRegistry.replaceSnapshot(priorSkills);
  agentRegistry.replaceSnapshot(priorAgents);
  // The fixture accounts were seen by the usage refresh; the next file starts from no account.
  resetQuotaRefreshMetaForTests();
  _setEnvInfoOverrideForTesting(null);
  _setMemoryDirOverrideForTesting(null);
  process.chdir(priorCwd);
  if (priorScratchpadDir === undefined) {
    delete process.env.OTHERSIDE_SCRATCHPAD_DIR;
  } else {
    process.env.OTHERSIDE_SCRATCHPAD_DIR = priorScratchpadDir;
  }
  if (priorConfigDir === undefined) {
    delete process.env.OTHERSIDE_CONFIG_DIR;
  } else {
    process.env.OTHERSIDE_CONFIG_DIR = priorConfigDir;
  }
  if (scratchDir !== undefined) {
    try {
      removeScratch(scratchDir);
    } catch {}
    scratchDir = undefined;
  }
});

function runInTempCwd<T>(scratchDir: string, fn: (tempCwd: string) => T): T {
  const tempCwd = mkdtempSync(join(scratchDir, "cwd-empty-"));
  const originalCwd = process.cwd();
  try {
    process.chdir(tempCwd);
    return fn(tempCwd);
  } finally {
    process.chdir(originalCwd);
    try {
      removeScratch(tempCwd);
    } catch {}
  }
}

function pinMetadata(body: Record<string, unknown>, sessionId: string): void {
  body.metadata = {
    user_id: JSON.stringify({
      device_id: "0".repeat(64),
      account_uuid: "acct-fixture",
      session_id: sessionId,
    }),
  };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function cleanPaths(val: unknown, scratchDir: string, tempCwd: string): unknown {
  if (typeof val === "string") {
    let cleaned = val;
    cleaned = cleaned.replaceAll(tempCwd, "<test-dir>");
    cleaned = cleaned.replaceAll(scratchDir, "<test-dir>");
    return cleaned;
  }
  if (Array.isArray(val)) {
    return val.map((item) => cleanPaths(item, scratchDir, tempCwd));
  }
  if (val !== null && typeof val === "object") {
    const res: Record<string, unknown> = {};
    for (const key of Object.keys(val)) {
      res[key] = cleanPaths((val as Record<string, unknown>)[key], scratchDir, tempCwd);
    }
    return res;
  }
  return val;
}

interface ComposedHarnessMini {
  systemBlocks: unknown;
  userPrepend: unknown;
  midSystemBlocks?: unknown;
}

function makeSnapshotObject(
  mode: "OFF" | "DEFAULT" | "ON",
  wire: string,
  tools: ProviderToolDeclaration[],
  harness: ComposedHarnessMini,
  scratchDir: string,
  tempCwd: string,
) {
  const agentDeclaration = tools.find((t) => t.name === "Agent");
  const workflowDeclaration = tools.find((t) => t.name === "Workflow");

  return cleanPaths(
    {
      mode,
      bodyHash: sha256(wire),
      body: JSON.parse(wire),
      toolNames: tools.map((t) => t.name),
      agentDeclaration,
      workflowDeclaration,
      harness: {
        systemBlocks: harness.systemBlocks,
        userPrepend: harness.userPrepend,
        midSystemBlocks: harness.midSystemBlocks,
      },
    },
    scratchDir,
    tempCwd,
  );
}

const ctx: RequestContext = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  effort: "high",
  permissionMode: "default",
  sessionId: "sess-fixture-00000000-0000-0000-0000-000000000000",
  cwd: "/workspace/fixture",
  agentic: true,
};

const messages: Message[] = [
  { role: "user", content: [{ type: "text", text: "explain the build" }] },
];

const currentDate = "2026-07-12";
const gitStatus = "On branch main";

describe("multiprovider assembly goldens", () => {
  const provider = providers.get("anthropic");

  it.each([
    { model: "claude-opus-4-6", isForkChild: false },
    { model: "claude-opus-4-6", isForkChild: true },
    { model: "claude-opus-4-6[1m]", isForkChild: false },
    { model: "claude-opus-4-6[1m]", isForkChild: true },
  ])("keeps reminders in user messages for $model (fork: $isForkChild)", (route) => {
    runInTempCwd(scratchDir!, () => {
      _resetWireLatchesForTests();
      const modelContext = { ...ctx, ...route };
      const history: Message[] = [
        ...messages,
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "<system-reminder>Fixture reminder</system-reminder>",
              reminder_type: "queued",
            },
          ],
        },
      ];
      const turn = assembleProviderTurn({
        ctx: modelContext,
        provider,
        messages: history,
        injections: makeQueue(),
        config: DEFAULT_CONFIG,
        currentDate,
        gitStatus,
      });
      const body = provider.translateRequest(modelContext, turn.messages, turn.tools) as Record<
        string,
        unknown
      >;
      expect(turn.harness.midSystemPromotion).toBe("off");
      expect(turn.harness.midSystemBlocks ?? []).toHaveLength(0);
      expect(body.model).toBe("claude-opus-4-6");
      expect(body.messages).toBeArray();
      const wireMessages = body.messages as Array<{
        role: string;
        content: unknown;
      }>;
      expect(wireMessages.some((message) => message.role === "system")).toBe(false);
      expect(JSON.stringify(wireMessages)).toContain("Fixture reminder");
      expect(provider.fingerprint(modelContext).betaHeaders).not.toContain(
        "mid-conversation-system-2026-04-07",
      );
    });
  });

  it("zai's availability notice names only what ToolSearch loads", () => {
    const zai = providers.get("zai");
    const zaiContext: RequestContext = { ...ctx, provider: "zai", model: "glm-5.3" };
    runInTempCwd(scratchDir!, () => {
      const declaredNames = providerToolDeclarations(zai, DEFAULT_CONFIG, {
        model: zaiContext.model,
      }).map((tool) => tool.name);
      const history = structuredClone(messages);
      announceAvailability(history, sessionAvailability(zaiContext, declaredNames));
      const turn = assembleProviderTurn({
        ctx: zaiContext,
        provider: zai,
        messages: history,
        injections: makeQueue(),
        config: DEFAULT_CONFIG,
        currentDate,
        gitStatus,
      });
      const body = zai.translateRequest(zaiContext, turn.messages, turn.tools) as {
        messages: Array<{ content: Array<{ type: string; text?: string }> }>;
      };
      const reminder = body.messages
        .flatMap((message) => message.content)
        .map((block) => block.text ?? "")
        .find((text) => text.includes("The following deferred tools are now available"));
      expect(reminder).toBeDefined();
      expect(reminder).not.toContain("also declared");
      const listed = reminder?.split("\n") ?? [];
      for (const name of declaredNames) expect(listed).not.toContain(name);
    });
  });

  it("multi-provider off", () => {
    const configOff = {
      ...DEFAULT_CONFIG,
      multiProvider: false,
    };

    runInTempCwd(scratchDir!, (tempCwd) => {
      function runAssembly() {
        _resetWireLatchesForTests();
        const injections = makeQueue();
        const turn = assembleProviderTurn({
          ctx,
          provider,
          messages,
          injections,
          config: configOff,
          currentDate,
          gitStatus,
        });
        const body = provider.translateRequest(ctx, turn.messages, turn.tools) as Record<
          string,
          unknown
        >;
        pinMetadata(body, ctx.sessionId);
        const wire = applyCchAttestation(JSON.stringify(body));
        return { turn, body, wire };
      }

      const { turn: turn1, body: body1, wire: wire1 } = runAssembly();
      const { wire: wire2 } = runAssembly();
      expect(wire1).toBe(wire2);

      const agentTool = turn1.tools.find((t) => t.name === "Agent");
      expect(agentTool).toBeDefined();
      const agentProps = (agentTool!.input_schema as { properties?: Record<string, unknown> })
        .properties;
      expect(agentProps?.provider).toBeUndefined();

      expect(agentTool!.description).not.toContain("Multi-provider orchestration");

      const bodyStr = JSON.stringify(body1);
      expect(bodyStr).not.toContain("Multi-provider orchestration");

      const snapshotObj = makeSnapshotObject(
        "OFF",
        wire1,
        turn1.tools,
        turn1.harness,
        scratchDir!,
        tempCwd,
      );
      expect(snapshotObj).toMatchSnapshot();
    });
  });

  it("multi-provider on", () => {
    const configOn = {
      ...DEFAULT_CONFIG,
      multiProvider: true,
    };

    runInTempCwd(scratchDir!, (tempCwd) => {
      function runAssembly() {
        _resetWireLatchesForTests();
        const injections = makeQueue();
        const turn = assembleProviderTurn({
          ctx,
          provider,
          messages,
          injections,
          config: configOn,
          currentDate,
          gitStatus,
        });
        const body = provider.translateRequest(ctx, turn.messages, turn.tools) as Record<
          string,
          unknown
        >;
        pinMetadata(body, ctx.sessionId);
        const wire = applyCchAttestation(JSON.stringify(body));
        return { turn, body, wire };
      }

      const { turn: turn1, wire: wire1 } = runAssembly();
      const { wire: wire2 } = runAssembly();
      expect(wire1).toBe(wire2);

      const agentTool = turn1.tools.find((t) => t.name === "Agent");
      expect(agentTool).toBeDefined();
      const agentProps = (agentTool!.input_schema as { properties?: Record<string, unknown> })
        .properties;
      expect(agentProps?.provider).toBeDefined();
      expect(agentProps?.model).toBeDefined();

      const harnessText = JSON.stringify(turn1.harness);
      expect(harnessText).toContain("Multi-provider orchestration is active in Default mode.");
      expect(harnessText).toContain("# Available models");
      expect(harnessText).toContain("## anthropic");
      expect(harnessText).toContain("claude-opus-5-5");

      const snapshotObj = makeSnapshotObject(
        "DEFAULT",
        wire1,
        turn1.tools,
        turn1.harness,
        scratchDir!,
        tempCwd,
      );
      expect(snapshotObj).toMatchSnapshot();
    });
  });
});

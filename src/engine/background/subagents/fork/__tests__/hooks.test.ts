import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runForkLoopExternal } from "@/engine/background/subagents/dispatcher.ts";
import type { Provider } from "@/engine/contract/types.ts";
import * as providers from "@/engine/providers/registry.ts";
import { agentTranscriptPathForCwd, sessionPathForCwd } from "@/engine/session/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const providerId = "subagent-start-hook-test" as RequestContext["provider"];
const model = "subagent-start-hook-model";

function makeCtx(cwd: string): RequestContext {
  return {
    provider: providerId,
    model,
    effort: null,
    permissionMode: "default",
    sessionId: `subagent-start-${crypto.randomUUID()}`,
    cwd,
  };
}

function registerProvider(events: ProviderEvent[]): void {
  const provider = {
    id: providerId,
    deferredOverrides: () => ({
      excludeFromCatalog: [],
      alwaysDeclare: [],
      emitDeferredReminder: false,
    }),
    translateRequest: (_ctx: RequestContext, _messages: Message[], _tools: unknown[]) => ({}),
    startStreamAttempt: () => ({
      events: (async function* () {
        for (const event of events) yield event;
      })(),
      abort: () => {},
    }),
    recoverableError: () => ({ kind: "fail", reason: "test" }),
  } as unknown as Provider;
  providers.register(provider);
}

describe("subagent start hooks", () => {
  test("fires with session, fork id, and agent type when the fork starts", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "otherside-subagent-start-hook-"));
    const outputPath = join(cwd, "hook.txt");
    const code =
      "require('node:fs').writeFileSync(process.argv[1], [process.env.SESSION_ID, process.env.SUBAGENT_ID, process.env.AGENT_TYPE].join('|'))";
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)} ${JSON.stringify(outputPath)}`;
    registerProvider([
      {
        kind: "text_delta",
        text: "The subagent start hook fired and the fork completed with a useful response.",
      },
      { kind: "message_stop", stop_reason: "stop" },
    ]);

    const ctx = makeCtx(cwd);
    const result = await runForkLoopExternal({
      ctx,
      name: "Hook Test Agent",
      body: "Finish normally.",
      allowSet: null,
      prompt: "Finish normally.",
      agentId: "hook-test-agent",
      agentHooks: {
        subagentStart: [{ matcher: "*", command, timeout: 2 }],
      },
    });

    expect(result.isError).toBe(false);
    expect(existsSync(outputPath)).toBe(true);
    const [sessionId, subagentId, agentType] = readFileSync(outputPath, "utf8").split("|");
    expect(sessionId).toBe(ctx.sessionId);
    expect(subagentId).toMatch(/^fork_/);
    expect(agentType).toBe("hook-test-agent");
    removeScratch(cwd);
  });
});

describe("subagent stop hooks", () => {
  test("receive the session base, the agent, its transcript and its last reply", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "otherside-subagent-stop-hook-"));
    const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(cwd, "config");
    const inputPath = join(cwd, "input.json");
    const envPath = join(cwd, "env.txt");
    const code = [
      "const fs = require('node:fs');",
      "fs.writeFileSync(process.argv[1], fs.readFileSync(0, 'utf8'));",
      "fs.writeFileSync(process.argv[2], [process.env.SESSION_ID, process.env.SUBAGENT_ID].join('|'));",
    ].join(" ");
    const command = [process.execPath, "-e", code, inputPath, envPath]
      .map((part) => JSON.stringify(part))
      .join(" ");
    const reply = "The review is finished and nothing else needs to change in this module.";
    registerProvider([
      { kind: "text_delta", text: reply },
      { kind: "message_stop", stop_reason: "stop" },
    ]);
    const ctx = { ...makeCtx(cwd), permissionMode: "accept-edits" as const };
    try {
      const result = await runForkLoopExternal({
        ctx,
        name: "Hook Test Agent",
        body: "Finish normally.",
        allowSet: null,
        prompt: "Finish normally.",
        agentId: "hook-test-agent",
        agentHooks: { stop: [{ matcher: "*", command, timeout: 5 }] },
      });

      expect(result.isError).toBe(false);
      const input = JSON.parse(readFileSync(inputPath, "utf8"));
      const forkId = input.agent_id;
      expect(forkId).toMatch(/^fork_/);
      expect(input).toEqual({
        hook_event_name: "SubagentStop",
        session_id: ctx.sessionId,
        transcript_path: sessionPathForCwd(cwd, ctx.sessionId),
        cwd,
        permission_mode: "acceptEdits",
        agent_id: forkId,
        agent_type: "hook-test-agent",
        agent_transcript_path: agentTranscriptPathForCwd(cwd, ctx.sessionId, forkId),
        stop_hook_active: false,
        last_assistant_message: reply,
        background_tasks: [],
        session_crons: [],
      });
      expect(readFileSync(envPath, "utf8")).toBe(`${ctx.sessionId}|${forkId}`);
    } finally {
      if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
      removeScratch(cwd);
    }
  });
});

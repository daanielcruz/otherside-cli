import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildResumedSession } from "@/boot/startup-session.ts";
import { clear as clearBackgroundTasks } from "@/engine/background/tasks/background.ts";
import {
  defaultEffortForModel,
  defaultModelForProvider,
  effortLevelsForModel,
  findModel,
} from "@/engine/model/catalog.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { CommandHookEntry } from "@/kernel/std/types/hook-entry.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { type PrintOutputFormat, runPrintMode } from "@/modes/print/index.ts";
import { Broker } from "@/store/app-store/broker.ts";
import {
  CONTEXT_FRAME,
  FIXTURE_CONTEXT,
  FIXTURE_REFUSAL,
  HOOK_BODY,
  hookInputs,
  occurrences,
  writePromptHook,
} from "./prompt-hook-fixture.ts";

/** A catalog model, so the print run knows its context window. */
const MODEL = "claude-sonnet-5-5";
const ANSWER = "fixture answer";

let root: string;
let workspace: string;
let broker: Broker;
let savedCwd: string;
const savedEnv = {
  configDir: process.env.OTHERSIDE_CONFIG_DIR,
  scratchpadDir: process.env.OTHERSIDE_SCRATCHPAD_DIR,
};
registerAllProviders();
const anthropic = providers.get("anthropic");
/** Every request body the provider received, in order. */
let requestBodies: string[] = [];

beforeEach(() => {
  savedCwd = getTrackedCwd();
  root = mkdtempSync(join(tmpdir(), "print-prompt-hooks-"));
  workspace = join(root, "workspace");
  mkdirSync(workspace);
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  process.env.OTHERSIDE_SCRATCHPAD_DIR = join(root, "scratchpad");
  broker = new Broker(
    {
      provider: "anthropic",
      model: MODEL,
      effort: "high",
      fastMode: false,
      permissionMode: "default",
      multiProvider: false,
    },
    { findModel, effortLevelsForModel, defaultEffortForModel, defaultModelForProvider },
  );
  requestBodies = [];
  providers.register({
    ...anthropic,
    startStreamAttempt: (_ctx, body) => {
      requestBodies.push(JSON.stringify(body));
      return {
        events: (async function* () {
          yield { kind: "message_start" as const, id: `fixture-answer-${requestBodies.length}` };
          yield { kind: "text_delta" as const, text: ANSWER };
          yield { kind: "message_stop" as const, stop_reason: "stop" as const };
        })(),
        abort: () => {},
      };
    },
  });
  emitQueue._resetForTests();
  clearBackgroundTasks();
});

afterEach(() => {
  providers.register(anthropic);
  broker.release();
  emitQueue._resetForTests();
  clearBackgroundTasks();
  restoreEnv("OTHERSIDE_CONFIG_DIR", savedEnv.configDir);
  restoreEnv("OTHERSIDE_SCRATCHPAD_DIR", savedEnv.scratchpadDir);
  setTrackedCwd(savedCwd);
  removeScratch(root);
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

interface PrintRun {
  code: number;
  stdout: string;
  stderr: string;
  /** What the run left in its session file; empty when it wrote none. */
  sessionFile: string;
}

/** A fresh print session whose UserPromptSubmit hook is `hook`, run on `prompt`. */
async function runHooked(
  hook: CommandHookEntry,
  prompt: string,
  outputFormat: PrintOutputFormat = "text",
): Promise<PrintRun> {
  const { session, agent } = await buildResumedSession({
    effectiveResumeId: null,
    resumeRecords: [],
    resumeRecordsArePartial: false,
    resumeUsageRecords: [],
    chainHead: null,
    isResume: false,
    broker,
    cfg: { ...DEFAULT_CONFIG, memoryRecall: false, hooks: { userPromptSubmit: [hook] } },
    isPrint: true,
    cwd: workspace,
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const writeOut = process.stdout.write;
  const writeErr = process.stderr.write;
  process.stdout.write = ((chunk: unknown) => stdout.push(String(chunk)) > 0) as never;
  process.stderr.write = ((chunk: unknown) => stderr.push(String(chunk)) > 0) as never;
  let code: number;
  try {
    code = await runPrintMode(agent, prompt, outputFormat, {
      sessionId: session.id,
      cwd: session.cwd,
      route: { provider: "anthropic", model: MODEL },
      permissionMode: "default",
      verbose: outputFormat === "stream-json",
      contextWindow: 200_000,
      pricing: null,
      maxTurns: null,
      toolNames: [],
      slashCommands: [],
      agentNames: [],
      skillNames: [],
      mcpServers: [],
      version: "0.0.0-test",
    });
  } finally {
    process.stdout.write = writeOut;
    process.stderr.write = writeErr;
  }
  const path = sessionPathForCwd(session.storageCwd, session.id);
  await enqueueWrite(path, async () => {});
  return {
    code,
    stdout: stdout.join(""),
    stderr: stderr.join(""),
    sessionFile: existsSync(path) ? readFileSync(path, "utf8") : "",
  };
}

function frames(stdout: string): Record<string, unknown>[] {
  return stdout
    .trim()
    .split("\n")
    .map((line): unknown => JSON.parse(line))
    .filter(isRecord);
}

const BLOCKED_PROMPT = "fixture prompt carrying a secret";
const SENT_PROMPT = "fixture prompt for the model";

describe("print prompt blocked by a UserPromptSubmit hook", () => {
  it("ends with the reason on stderr and exit 1, before any request or prompt record", async () => {
    const run = await runHooked(writePromptHook(root, HOOK_BODY.exitBlock), BLOCKED_PROMPT);

    expect(run.code).toBe(1);
    expect(run.stderr).toBe(`prompt blocked by hook: ${FIXTURE_REFUSAL}\n`);
    expect(run.stdout).toBe("");
    expect(requestBodies).toEqual([]);
    expect(run.sessionFile).not.toContain(BLOCKED_PROMPT);
    expect(hookInputs(root)).toEqual([
      { hook_event_name: "UserPromptSubmit", prompt: BLOCKED_PROMPT },
    ]);
  });

  it("reports a json result that names the hook as what stopped the run", async () => {
    const run = await runHooked(
      writePromptHook(root, HOOK_BODY.decisionBlock),
      BLOCKED_PROMPT,
      "json",
    );

    expect(run.code).toBe(1);
    expect(run.stderr).toBe(`prompt blocked by hook: ${FIXTURE_REFUSAL}\n`);
    expect(JSON.parse(run.stdout)).toMatchObject({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 0,
      result: "",
      terminal_reason: "hook_stopped",
      errors: [FIXTURE_REFUSAL],
    });
    expect(requestBodies).toEqual([]);
  });

  it("streams the init frame and that result, nothing in between", async () => {
    const run = await runHooked(
      writePromptHook(root, HOOK_BODY.exitBlock),
      BLOCKED_PROMPT,
      "stream-json",
    );

    expect(run.code).toBe(1);
    const emitted = frames(run.stdout);
    expect(emitted.map((frame) => [frame.type, frame.subtype])).toEqual([
      ["system", "init"],
      ["result", "error_during_execution"],
    ]);
    expect(emitted[1]).toMatchObject({
      terminal_reason: "hook_stopped",
      errors: [FIXTURE_REFUSAL],
    });
    expect(requestBodies).toEqual([]);
  });
});

describe("print prompt with hook context", () => {
  it("sends the context once, after its prompt, in the context frame", async () => {
    const run = await runHooked(writePromptHook(root, HOOK_BODY.context), SENT_PROMPT);

    expect(run.code).toBe(0);
    expect(run.stdout).toBe(`${ANSWER}\n`);
    expect(run.stderr).toBe("");
    expect(requestBodies).toHaveLength(1);
    const body = requestBodies[0] ?? "";
    expect(occurrences(body, FIXTURE_CONTEXT)).toBe(1);
    expect(body).toContain(CONTEXT_FRAME);
    expect(body.indexOf(SENT_PROMPT)).toBeLessThan(body.indexOf(CONTEXT_FRAME));
    expect(hookInputs(root)).toHaveLength(1);
  });

  it("sends context given under hookSpecificOutput once, after its prompt", async () => {
    const run = await runHooked(writePromptHook(root, HOOK_BODY.nestedContext), SENT_PROMPT);

    expect(run.code).toBe(0);
    expect(requestBodies).toHaveLength(1);
    const body = requestBodies[0] ?? "";
    expect(occurrences(body, FIXTURE_CONTEXT)).toBe(1);
    expect(body.indexOf(SENT_PROMPT)).toBeLessThan(body.indexOf(CONTEXT_FRAME));
  });

  it("reports an ordinary success in stream-json", async () => {
    const run = await runHooked(
      writePromptHook(root, HOOK_BODY.context),
      SENT_PROMPT,
      "stream-json",
    );

    expect(run.code).toBe(0);
    expect(frames(run.stdout).at(-1)).toMatchObject({
      type: "result",
      subtype: "success",
      terminal_reason: "completed",
      result: ANSWER,
    });
    expect(occurrences(requestBodies[0] ?? "", FIXTURE_CONTEXT)).toBe(1);
  });
});

describe("print prompt whose hook only warns", () => {
  it("sends the prompt without the output of a hook that timed out, warning on stderr", async () => {
    const run = await runHooked(
      writePromptHook(root, `${HOOK_BODY.context}\nawait Bun.sleep(1000);`, 0.05),
      SENT_PROMPT,
    );

    expect(run.code).toBe(0);
    expect(run.stderr).toContain("UserPromptSubmit hook");
    expect(run.stderr).toContain("timed out after 50ms");
    expect(requestBodies).toHaveLength(1);
    expect(requestBodies[0]).toContain(SENT_PROMPT);
    expect(requestBodies[0]).not.toContain(FIXTURE_CONTEXT);
  });

  it("sends the prompt when the hook fails to start, warning on stderr", async () => {
    const spawn = Bun.spawn;
    const failHookSpawn = spyOn(Bun, "spawn").mockImplementation(
      new Proxy(spawn, {
        apply(target, receiver: unknown, args: unknown[]) {
          const options = args[1] ?? args[0];
          if (
            isRecord(options) &&
            isRecord(options.env) &&
            typeof options.env.PROMPT_TEXT === "string"
          )
            throw new Error("fixture hook spawn failed");
          return Reflect.apply(target, receiver, args);
        },
      }),
    );
    let run: PrintRun;
    try {
      run = await runHooked(writePromptHook(root, HOOK_BODY.exitBlock), SENT_PROMPT);
    } finally {
      failHookSpawn.mockRestore();
    }

    expect(run.code).toBe(0);
    expect(run.stderr).toContain("UserPromptSubmit hook");
    expect(run.stderr).toContain("fixture hook spawn failed");
    expect(requestBodies).toHaveLength(1);
    expect(requestBodies[0]).toContain(SENT_PROMPT);
    expect(hookInputs(root)).toEqual([]);
  });

  it("sends the prompt after a non-blocking failure, keeping its output off the request", async () => {
    const run = await runHooked(writePromptHook(root, HOOK_BODY.nonBlockingFailure), SENT_PROMPT);

    expect(run.code).toBe(0);
    expect(run.stderr).toContain("Failed with non-blocking status code: fixture warning detail");
    expect(requestBodies).toHaveLength(1);
    expect(requestBodies[0]).not.toContain("fixture warning detail");
  });
});

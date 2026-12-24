import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runForkLoopExternal } from "@/engine/background/subagents/dispatcher.ts";
import type { Provider } from "@/engine/contract/types.ts";
import * as providers from "@/engine/providers/registry.ts";
import {
  clearReadStateForScope,
  readSetContains,
  readSetInsert,
} from "@/engine/tools/builtins/read/state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const providerId = "read-state-inheritance-test" as RequestContext["provider"];
const PARENT_SCOPE = "read-state-inheritance-parent";

let tempDir: string;
let parentReadFile: string;
let prevConfigDir: string | undefined;
let prevEphemeral: string | undefined;
let childSawParentRead: boolean | undefined;

function registerProvider(forkId: string): void {
  providers.register({
    id: providerId,
    deferredOverrides: () => ({
      excludeFromCatalog: [],
      alwaysDeclare: [],
      emitDeferredReminder: false,
    }),
    translateRequest: () => {
      childSawParentRead = readSetContains(forkId, parentReadFile);
      return {};
    },
    startStreamAttempt: () => ({
      events: (async function* () {
        yield { kind: "text_delta", text: "Done." };
        yield { kind: "message_stop", stop_reason: "stop" };
      })(),
      abort: () => {},
    }),
    recoverableError: () => ({ kind: "fail", reason: "test" }),
  } as unknown as Provider);
}

function parentCtx(): RequestContext {
  return {
    provider: providerId,
    model: "read-state-inheritance-model",
    effort: null,
    permissionMode: "default",
    sessionId: `read-state-inheritance-${crypto.randomUUID()}`,
    cwd: tempDir,
    parentThreadId: "read-state-inheritance-session",
    agentOwnerId: PARENT_SCOPE,
  };
}

function runChild(forkId: string, spec: { inheritParentTurn?: boolean; resumed?: boolean }) {
  registerProvider(forkId);
  return runForkLoopExternal({
    ctx: parentCtx(),
    name: "Read State Child",
    body: "Finish.",
    allowSet: null,
    prompt: "Finish.",
    agentId: "read-state-child",
    forkId,
    initialMessages: [{ role: "user", content: [{ type: "text", text: "Parent context." }] }],
    ...(spec.inheritParentTurn === true ? { inheritParentTurn: true } : {}),
    ...(spec.resumed === true ? { preserveDurableSpec: true } : {}),
  });
}

describe("fork read state", () => {
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "otherside-read-state-inheritance-"));
    prevConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    prevEphemeral = process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(tempDir, "config");
    process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = join(tempDir, "ephemeral-sessions");
    parentReadFile = join(tempDir, "parent-read.ts");
    writeFileSync(parentReadFile, "export const seen = true;\n");
    readSetInsert(PARENT_SCOPE, parentReadFile, "export const seen = true;\n");
    childSawParentRead = undefined;
  });

  afterEach(() => {
    clearReadStateForScope(PARENT_SCOPE);
    if (prevConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = prevConfigDir;
    if (prevEphemeral === undefined) delete process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
    else process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = prevEphemeral;
    removeScratch(tempDir);
  });

  test("a fork that carries on the parent's conversation starts with the parent's reads", async () => {
    const result = await runChild("fork_read_state_inherits", { inheritParentTurn: true });

    expect(result.isError).toBe(false);
    expect(childSawParentRead).toBe(true);
  });

  test("a fresh agent starts with no recorded reads", async () => {
    await runChild("fork_read_state_fresh", {});

    expect(childSawParentRead).toBe(false);
  });

  test("a resumed fork starts with no recorded reads", async () => {
    await runChild("fork_read_state_resumed", { inheritParentTurn: true, resumed: true });

    expect(childSawParentRead).toBe(false);
  });

  test("the child's reads are released when it finishes, and the parent keeps its own", async () => {
    const forkId = "fork_read_state_released";
    await runChild(forkId, { inheritParentTurn: true });

    expect(readSetContains(forkId, parentReadFile)).toBe(false);
    expect(readSetContains(PARENT_SCOPE, parentReadFile)).toBe(true);
  });
});

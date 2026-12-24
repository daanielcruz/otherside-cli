import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ContentBlock, ToolCall } from "@/kernel/std/types/message.ts";
import { scriptedProvider, turnEvents, turnHost } from "./turn-fixture.ts";

// Root reads through any mode, and Windows ignores POSIX modes.
const directoryModesHold = process.platform !== "win32" && process.getuid?.() !== 0;

let root: string;
let cwd: string;
let unreadable: string;
let previousConfigDir: string | undefined;
let previousTrackedCwd: string;

beforeEach(() => {
  registerAllBuiltins();
  previousTrackedCwd = getTrackedCwd();
  root = mkdtempSync(join(tmpdir(), "turn-unreadable-paths-"));
  cwd = join(root, "project");
  unreadable = join(root, "unreadable");
  mkdirSync(cwd);
  mkdirSync(unreadable);
  chmodSync(unreadable, 0o000);
  previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
});

afterEach(() => {
  setTrackedCwd(previousTrackedCwd);
  chmodSync(unreadable, 0o700);
  removeScratch(root);
  if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
  emitQueue._resetForTests();
});

/** Runs one turn whose model makes `call`, then answers once it hears back. */
async function runTurnWithCall(call: ToolCall) {
  const previousProvider = providers.get("xai");
  const fake = scriptedProvider([
    [
      { kind: "tool_call_complete", ...call },
      { kind: "message_stop", stop_reason: "tool_calls" },
    ],
    "<reply>",
  ]);
  providers.register(fake.provider);
  const host = turnHost("unreadable-paths-session", { cwd, permissionMode: "yolo" });
  try {
    await turnEvents(host);
  } finally {
    providers.register(previousProvider);
  }
  const results = host.deps.session.messages.flatMap((message) =>
    Array.isArray(message.content) ? message.content : [],
  );
  return { providerCalls: fake.calls(), toolResult: toolResultFor(results, call.id) };
}

function toolResultFor(blocks: ContentBlock[], id: string): ContentBlock | undefined {
  return blocks.find((block) => block.type === "tool_result" && block.tool_use_id === id);
}

describe("a tool call naming a path inside a directory this machine cannot read", () => {
  it.skipIf(!directoryModesHold)(
    "hands a Bash result back to the model and the turn goes on",
    async () => {
      const remoteDirectory = join(unreadable, "remote-dir");
      const { providerCalls, toolResult } = await runTurnWithCall({
        id: "call-bash",
        name: "Bash",
        input: { command: `echo 'ls -la ${remoteDirectory}'`, description: "<description>" },
      });

      expect(providerCalls).toBe(2);
      expect(toolResult).toMatchObject({ type: "tool_result", tool_use_id: "call-bash" });
    },
  );

  it.skipIf(!directoryModesHold)(
    "hands a Write failure back to the model and the turn goes on",
    async () => {
      const { providerCalls, toolResult } = await runTurnWithCall({
        id: "call-write",
        name: "Write",
        input: {
          file_path: join(unreadable, "remote-dir", "unit.service"),
          content: "<content>",
        },
      });

      expect(providerCalls).toBe(2);
      expect(toolResult).toMatchObject({
        type: "tool_result",
        tool_use_id: "call-write",
        is_error: true,
      });
    },
  );
});

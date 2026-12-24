import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { deliverNestedInstructions } from "@/engine/queue/runtime/nested-memory.ts";
import type { AgentDeps } from "@/engine/queue/runtime/turn/types.ts";
import {
  clearReadStateForScope,
  MAIN_SCOPE,
  readSetInsert,
} from "@/engine/tools/builtins/read/state.ts";
import { nestedInstructionsReminder } from "@/harness/reminders/nested-instructions.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock, Message, ToolCall } from "@/kernel/std/types/message.ts";
import {
  createMemoryFixture,
  type MemoryFixture,
} from "@/kernel/storage/memory/__tests__/fixture.ts";

let fixture: MemoryFixture;
let messages: Message[];
let deps: AgentDeps;

beforeEach(() => {
  fixture = createMemoryFixture();
  messages = [];
  deps = {
    session: {
      cwd: fixture.project,
      id: "session-placeholder",
      messages,
      records: [],
      persist: false,
    },
    config: {},
  } as unknown as AgentDeps;
  clearReadStateForScope(MAIN_SCOPE);
});

afterEach(() => {
  clearReadStateForScope(MAIN_SCOPE);
  fixture.cleanup();
});

function readCall(relativePath: string, name = "Read"): ToolCall {
  return {
    id: `call-${relativePath}`,
    name,
    input: { file_path: join(fixture.project, relativePath) },
  };
}

function resultFor(call: ToolCall, isError = false): ContentBlock {
  return {
    type: "tool_result",
    tool_use_id: call.id,
    content: "ok",
    ...(isError ? { is_error: true } : {}),
  };
}

/** Runs one batch and keeps its blocks in the conversation, as the turn loop does. */
function batch(calls: ToolCall[], options: { failed?: boolean } = {}) {
  const blocks = calls.map((call) => resultFor(call, options.failed === true));
  const events: AgentEvent[] = [...deliverNestedInstructions(deps, calls, blocks)];
  messages.push({ role: "user", content: blocks });
  return { blocks, events };
}

describe("instruction files a Read pulls in", () => {
  it("ride the conversation after the batch's results, once", () => {
    const agents = fixture.write("workspace/app/AGENTS.md", "app rules");
    const first = readCall("app/one.ts");
    const { blocks, events } = batch([first]);
    expect(blocks).toEqual([
      resultFor(first),
      { type: "text", text: nestedInstructionsReminder(agents, "app rules") },
    ]);
    expect(events).toEqual([
      { kind: "instructions_loaded", displayPath: join("app", "AGENTS.md") },
    ]);

    const again = batch([readCall("app/two.ts")]);
    expect(again.events).toEqual([]);
    expect(again.blocks).toHaveLength(1);
  });

  it("come back once the conversation no longer carries them", () => {
    fixture.write("workspace/app/AGENTS.md", "app rules");
    batch([readCall("app/one.ts")]);
    messages.length = 0;
    expect(batch([readCall("app/two.ts")]).events).toHaveLength(1);
  });

  it("are not pulled in by other tools or by a Read that failed", () => {
    fixture.write("workspace/app/AGENTS.md", "app rules");
    expect(batch([readCall("app/one.ts", "Edit")]).events).toEqual([]);
    expect(batch([readCall("app/one.ts")], { failed: true }).events).toEqual([]);
  });

  it("skip a file the agent already read itself", () => {
    const agents = fixture.write("workspace/app/AGENTS.md", "app rules");
    readSetInsert(MAIN_SCOPE, agents, "app rules");
    expect(batch([readCall("app/AGENTS.md")]).events).toEqual([]);
  });
});

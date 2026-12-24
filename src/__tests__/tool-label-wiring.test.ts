import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { wireToolCallPayload } from "@/backend/app/session/sync/rails/durable.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import {
  _resetToolLabelResolverForTests,
  registerToolLabelResolver,
} from "@/kernel/channels/tool-label.ts";
import { resolveToolLabel } from "@/ui/transcript/tool-render/label.ts";

function toolCall(toolName: string, args: unknown) {
  return { type: "tool_call", tool_name: toolName, args, call_id: "call-1" };
}

describe("the transcript title resolver behind the tool label channel", () => {
  beforeAll(() => {
    registerAllBuiltins();
    registerToolLabelResolver(resolveToolLabel);
  });

  afterAll(() => {
    _resetToolLabelResolverForTests();
  });

  test("gives the companion the stop and edit titles the transcript shows", () => {
    expect(wireToolCallPayload(toolCall("TaskStop", { task_id: "b1" })).display_name).toBe(
      "Stop Task",
    );
    const edit = toolCall("Edit", { file_path: "/repo/a.ts", old_string: "a", new_string: "b" });
    expect(wireToolCallPayload(edit).display_name).toBe("Update");
  });

  test("leaves the name out for a call the transcript does not title", () => {
    expect(
      wireToolCallPayload(toolCall("ToolSearch", { query: "select:WebFetch" })),
    ).not.toHaveProperty("display_name");
  });
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  _resetToolLabelResolverForTests,
  registerToolLabelResolver,
  type ToolLabelInput,
  toolLabelFor,
} from "@/kernel/channels/tool-label.ts";
import { formatMcpToolLabel } from "@/kernel/mcp/index.ts";
import { wireToolCallPayload } from "../rails/durable.ts";

/** Titles a transcript fixture gives; a tool missing here is one it does not title. */
const FIXTURE_TITLES: Record<string, string> = {
  TaskStop: "Stop Task",
  WebFetch: "Fetch",
  NotebookEdit: "Edit Notebook",
  Edit: "Update",
  Workflow: "Workflow",
};

function fixtureLabel(input: ToolLabelInput): string {
  if (input.mcpIdentity) return formatMcpToolLabel(input.mcpIdentity);
  return FIXTURE_TITLES[input.name] ?? "";
}

function toolCall(toolName: string, args: unknown, extra: Record<string, unknown> = {}) {
  return { type: "tool_call", tool_name: toolName, args, call_id: "call-1", ...extra };
}

describe("the tool_call payload sent to the companion", () => {
  beforeAll(() => {
    registerToolLabelResolver(fixtureLabel);
  });

  afterAll(() => {
    _resetToolLabelResolverForTests();
  });

  test("names each call exactly as the transcript titles it", () => {
    const calls = [
      toolCall("TaskStop", { task_id: "b1" }),
      toolCall("WebFetch", { url: "https://example.com" }),
      toolCall("NotebookEdit", { notebook_path: "/repo/a.ipynb" }),
      toolCall("Edit", { file_path: "/repo/a.ts", old_string: "a", new_string: "b" }),
      toolCall("Workflow", { name: "nightly" }),
    ];

    for (const call of calls) {
      expect(wireToolCallPayload(call).display_name).toBe(
        toolLabelFor({ name: call.tool_name, args: call.args }),
      );
    }
  });

  test("names an MCP call from the identity stored with it", () => {
    const call = toolCall(
      "mcp__example_server__create_issue",
      {},
      { mcpIdentity: { server: "example-server", tool: "Create issue" } },
    );

    expect(wireToolCallPayload(call).display_name).toBe("example-server - Create issue (MCP)");
  });

  test("leaves the name out for a call the transcript does not title", () => {
    expect(wireToolCallPayload(toolCall("TaskCreate", { subject: "x" }))).not.toHaveProperty(
      "display_name",
    );
  });

  test("carries the raw tool name when no transcript title is registered", () => {
    _resetToolLabelResolverForTests();
    try {
      expect(wireToolCallPayload(toolCall("Edit", {})).display_name).toBe("Edit");
    } finally {
      registerToolLabelResolver(fixtureLabel);
    }
  });
});

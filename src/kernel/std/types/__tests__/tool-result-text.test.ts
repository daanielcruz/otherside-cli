import { describe, expect, it } from "bun:test";
import { toolResultText } from "@/kernel/std/types/message.ts";

describe("toolResultText", () => {
  it("says what a reference load carried, so a wire without reference expansion still shows the success", () => {
    expect(
      toolResultText([
        { type: "tool_reference", tool_name: "SendMessage" },
        { type: "tool_reference", tool_name: "TaskStop" },
      ]),
    ).toBe("Loaded: SendMessage\nLoaded: TaskStop");
  });

  it("keeps a plain text result untouched", () => {
    const result = toolResultText([{ type: "text", text: "No matching deferred tools found" }]);
    expect(result).toBe("No matching deferred tools found");
  });
});

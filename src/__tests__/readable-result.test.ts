import { describe, expect, test } from "bun:test";
import { readableResult, shownToolResult } from "@/kernel/std/readable-result.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";

const IMAGE_DATA = "A".repeat(2_000);
const WITH_IMAGE = [
  { type: "text", text: "captured" },
  { type: "image", source: { type: "base64", media_type: "image/png", data: IMAGE_DATA } },
];

describe("a stored tool result, as a person reads it", () => {
  test("shows text blocks as text and an image as a label", () => {
    expect(readableResult([{ type: "text", text: "hello" }])).toBe("hello");
    expect(readableResult(WITH_IMAGE)).toBe("captured\n[image: image/png]");
  });

  test("leaves plain text and tool references as they are", () => {
    const references = [{ type: "tool_reference", tool_name: "WebFetch" }];
    expect(readableResult("plain")).toBe("plain");
    expect(readableResult(references)).toBe(references);
  });

  test("prefers the text written for display", () => {
    expect(shownToolResult({ result: "for the model", toolUseResult: "for the reader" })).toBe(
      "for the reader",
    );
    expect(shownToolResult({ result: WITH_IMAGE, toolUseResult: WITH_IMAGE })).toBe(
      "captured\n[image: image/png]",
    );
  });

  test("shows an agent's own result when the stored details are not display text", () => {
    const ts = "2026-01-01T00:00:00.000Z";
    const shown = JSON.stringify(
      sessionRecordsToTranscript([
        { type: "tool_call", ts, call_id: "call", tool_name: "Agent", args: { prompt: "look" } },
        {
          type: "tool_result",
          ts,
          call_id: "call",
          result: [{ type: "text", text: "the agent's answer" }],
          toolUseResult: { internalDetail: "not for display" },
          is_error: false,
        },
      ]),
    );
    expect(shown).toContain("the agent's answer");
    expect(shown).not.toContain("not for display");
  });

  test("keeps image data out of a resumed transcript", () => {
    const ts = "2026-01-01T00:00:00.000Z";
    const shown = JSON.stringify(
      sessionRecordsToTranscript([
        { type: "tool_call", ts, call_id: "call", tool_name: "mcp__lab__shot", args: {} },
        { type: "tool_result", ts, call_id: "call", result: WITH_IMAGE, is_error: false },
      ]),
    );
    expect(shown).toContain("[image: image/png]");
    expect(shown).not.toContain(IMAGE_DATA);
  });
});

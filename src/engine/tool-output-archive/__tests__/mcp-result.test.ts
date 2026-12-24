import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureMcpResultBlocks } from "@/engine/tool-output-archive/mcp-result.ts";

const originalDirectory = process.env.OTHERSIDE_TOOL_RESULTS_DIR;
const directories: string[] = [];

afterEach(async () => {
  if (originalDirectory === undefined) delete process.env.OTHERSIDE_TOOL_RESULTS_DIR;
  else process.env.OTHERSIDE_TOOL_RESULTS_DIR = originalDirectory;
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function isolatedDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "tool-result-blocks-"));
  directories.push(directory);
  process.env.OTHERSIDE_TOOL_RESULTS_DIR = directory;
  return directory;
}

describe("MCP result metadata", () => {
  test("retains text block boundaries without changing text", async () => {
    const content = [
      { type: "text" as const, text: "First\nSecond" },
      { type: "text" as const, text: '{"ok":true}' },
    ];
    const meta = await captureMcpResultBlocks({
      toolName: "mcp__fixture__tool",
      callId: "call",
      content,
    });
    expect(meta).toEqual({ kind: "mcp", blocks: content });
  });

  test("saves image sources and keeps their position between text blocks", async () => {
    const root = await isolatedDirectory();
    const bytes = Buffer.from("fixture-image");
    const meta = await captureMcpResultBlocks({
      toolName: "mcp__fixture__tool",
      callId: "../../call",
      content: [
        { type: "text", text: "Before" },
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: bytes.toString("base64") },
        },
        { type: "text", text: "After" },
      ],
    });
    const image = meta?.blocks[1];
    expect(image?.type).toBe("image");
    if (image?.type !== "image" || !image.path) throw new Error("Expected a saved image source");
    expect(image.path.startsWith(join(root, "mcp-image-"))).toBe(true);
    expect(await readFile(image.path)).toEqual(bytes);
    expect(meta?.blocks[0]).toEqual({ type: "text", text: "Before" });
    expect(meta?.blocks[2]).toEqual({ type: "text", text: "After" });
    expect(JSON.stringify(meta)).not.toContain(bytes.toString("base64"));
  });

  test("retains an image when its source cannot be saved", async () => {
    const root = await isolatedDirectory();
    const occupied = join(root, "occupied");
    await writeFile(occupied, "fixture");
    process.env.OTHERSIDE_TOOL_RESULTS_DIR = occupied;
    const meta = await captureMcpResultBlocks({
      toolName: "mcp__fixture__tool",
      callId: "call",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } },
      ],
    });
    expect(meta).toEqual({ kind: "mcp", blocks: [{ type: "image" }] });
  });

  test("does not add metadata to plain text or non-MCP tools", async () => {
    expect(
      await captureMcpResultBlocks({
        toolName: "mcp__fixture__tool",
        callId: "call",
        content: "Text",
      }),
    ).toBeUndefined();
    expect(
      await captureMcpResultBlocks({
        toolName: "Bash",
        callId: "call",
        content: [{ type: "text", text: "Text" }],
      }),
    ).toBeUndefined();
  });
});

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveToolOutputArchiveDirectory } from "@/engine/tool-output-archive/files.ts";
import type { McpResultMeta, ToolResultContentBlock } from "@/kernel/std/types/message.ts";

export async function captureMcpResultBlocks(input: {
  toolName: string;
  callId: string;
  content: string | ToolResultContentBlock[];
}): Promise<McpResultMeta | undefined> {
  if (!input.toolName.startsWith("mcp__") || typeof input.content === "string") return undefined;
  const blocks: McpResultMeta["blocks"] = [];
  for (const [index, block] of input.content.entries()) {
    if (block.type === "text") blocks.push({ type: "text", text: block.text });
    else if (block.type === "image") {
      const path = await archiveImageSource(block, `${input.callId}-${index}`);
      blocks.push({ type: "image", ...(path ? { path } : {}) });
    }
  }
  return { kind: "mcp", blocks };
}

async function archiveImageSource(
  block: Extract<ToolResultContentBlock, { type: "image" }>,
  identity: string,
): Promise<string | undefined> {
  const root = resolveToolOutputArchiveDirectory();
  const id = createHash("sha256").update(identity).digest("hex").slice(0, 24);
  const extension =
    block.source.media_type === "image/jpeg" ? "jpg" : block.source.media_type.slice(6);
  const path = join(root, `mcp-image-${id}.${extension}`);
  try {
    await mkdir(root, { recursive: true });
    await writeFile(path, Buffer.from(block.source.data, "base64"));
    return path;
  } catch {
    // A missing source file must not discard the image or its tool result.
    return undefined;
  }
}

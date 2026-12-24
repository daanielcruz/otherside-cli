import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { prepareRequestImage } from "@/engine/contract/defaults/prepare-request-images.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ToolResultContentBlock } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { Read } from "../read.ts";

registerAllProviders();

function opaquePng(width: number, height: number): Buffer {
  const png = new PNG({ width, height });
  for (let offset = 0; offset < png.data.length; offset += 4) {
    png.data[offset] = (offset / 4) % 251;
    png.data[offset + 1] = 91;
    png.data[offset + 2] = 173;
    png.data[offset + 3] = 255;
  }
  return PNG.sync.write(png);
}

describe("Read image results", () => {
  it("sizes the image for the session's route once, at read time", async () => {
    const directory = mkdtempSync(join(tmpdir(), "otherside-read-image-"));
    const filePath = join(directory, "fixture.png");
    const original = opaquePng(1800, 1500);
    writeFileSync(filePath, original);

    try {
      const context: RequestContext = {
        provider: "anthropic",
        model: "claude-sonnet-5",
        sessionId: "read-image-session",
        cwd: directory,
        effort: null,
        permissionMode: "default",
      };
      const result = await Read.run(
        { id: "read-image", name: "Read", input: { file_path: filePath } },
        context,
      );
      const content = result.content as ToolResultContentBlock[];
      const image = content.find((block) => block.type === "image");

      expect(image?.type).toBe("image");
      if (!image || image.type !== "image") throw new Error("Read image missing");
      // History holds the copy the route takes, so no request re-encodes it.
      expect(image.source.data).not.toBe(original.toString("base64"));
      expect(image.dimensions).toMatchObject({ originalWidth: 1800, originalHeight: 1500 });
      expect(prepareRequestImage(image, { provider: "anthropic", model: "claude-sonnet-5" })).toBe(
        image,
      );
    } finally {
      removeScratch(directory);
    }
  });

  it("refuses an empty image file instead of storing an empty image", async () => {
    const directory = mkdtempSync(join(tmpdir(), "otherside-read-image-"));
    const filePath = join(directory, "empty.png");
    writeFileSync(filePath, Buffer.alloc(0));
    try {
      const result = await Read.run(
        { id: "read-empty", name: "Read", input: { file_path: filePath } },
        {
          provider: "anthropic",
          model: "claude-sonnet-5",
          sessionId: "read-image-session",
          cwd: directory,
          effort: null,
          permissionMode: "default",
        },
      );
      expect(result.is_error).toBe(true);
      expect(String(result.content)).toContain("image file is empty (0 bytes)");
    } finally {
      removeScratch(directory);
    }
  });

  it("refuses a file whose bytes are not an image despite its extension", async () => {
    const directory = mkdtempSync(join(tmpdir(), "otherside-read-image-"));
    const filePath = join(directory, "page.png");
    writeFileSync(filePath, "<html><body>Sign in</body></html>");
    try {
      const result = await Read.run(
        { id: "read-fake", name: "Read", input: { file_path: filePath } },
        {
          provider: "anthropic",
          model: "claude-sonnet-5",
          sessionId: "read-image-session",
          cwd: directory,
          effort: null,
          permissionMode: "default",
        },
      );
      expect(result.is_error).toBe(true);
      expect(String(result.content)).toContain("is not a PNG, JPEG, GIF or WebP file");
    } finally {
      removeScratch(directory);
    }
  });
});

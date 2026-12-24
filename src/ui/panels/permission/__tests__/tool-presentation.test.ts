import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PendingPermission } from "@/kernel/channels/permission.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { toolPresentation } from "../tool-presentation.ts";

const WIDTH = 120;

function pending(toolName: string, input: Record<string, unknown>, reason?: string) {
  const request: PendingPermission = {
    id: "p-1",
    toolName,
    argsPreview: "",
    input,
    rule: null,
    resolve: () => {},
    ...(reason === undefined ? {} : { reason }),
  };
  return request;
}

function shown(request: PendingPermission) {
  const presentation = toolPresentation(request, WIDTH);
  return {
    title: presentation.title,
    question: presentation.question.map((segment) => segment.text).join(""),
    emphasized: presentation.question
      .filter((segment) => segment.bold)
      .map((segment) => segment.text),
    body: presentation.body.map((line) => stripAnsi(line).trimEnd()),
    bodyInset: presentation.bodyInset,
    framed: presentation.framed?.map((line) => stripAnsi(line).trimEnd()) ?? null,
    reason: presentation.reason,
  };
}

function withFile<T>(content: string | null, run: (filePath: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "permission-presentation-"));
  const filePath = join(root, "notes.txt");
  if (content !== null) writeFileSync(filePath, content);
  try {
    return run(filePath);
  } finally {
    removeScratch(root);
  }
}

describe("permission prompt content", () => {
  it("states a command's description, frames the command and keeps why it needs approval", () => {
    const view = shown(
      pending(
        "Bash",
        { command: "make check", description: "Run checks" },
        "This command requires approval",
      ),
    );
    expect(view.body).toEqual(["Run checks"]);
    expect(view.bodyInset).toBe(0);
    expect(view.framed).toEqual(["make check"]);
    expect(view.reason).toBe("This command requires approval");
  });

  it("shows a tab in a command as one space", () => {
    const view = shown(pending("Bash", { command: "printf\t'%s'", description: "Print" }));
    expect(view.framed).toEqual(["printf '%s'"]);
  });

  it("previews a new file's numbered lines in a dashed frame", () => {
    withFile(null, (filePath) => {
      const view = shown(pending("Write", { file_path: filePath, content: "alpha\nbeta\n" }));
      expect(view.title).toBe("Create file");
      expect(view.framed).toEqual([" 1 alpha", " 2 beta"]);
      expect(view.bodyInset).toBe(0);
      expect(view.question).toBe("Do you want to create notes.txt?");
      expect(view.emphasized).toEqual(["notes.txt"]);
    });
  });

  it("previews an edit as a numbered diff in a dashed frame", () => {
    withFile("hello\n", (filePath) => {
      const view = shown(
        pending("Edit", { file_path: filePath, old_string: "hello", new_string: "goodbye" }),
      );
      expect(view.title).toBe("Edit file");
      expect(view.framed).toEqual([" 1 -hello", " 1 +goodbye"]);
      expect(view.question).toBe("Do you want to make this edit to notes.txt?");
    });
  });

  it("names an existing file a write replaces as an overwrite", () => {
    withFile("hello\n", (filePath) => {
      const view = shown(pending("Write", { file_path: filePath, content: "goodbye\n" }));
      expect(view.title).toBe("Overwrite file");
      expect(view.framed).toEqual([" 1 -hello", " 1 +goodbye"]);
      expect(view.question).toBe("Do you want to overwrite notes.txt?");
    });
  });

  it("shows a read as the call it is", () => {
    const view = shown(pending("Read", { file_path: "/outside/data.txt" }));
    expect(view.body).toEqual(["Read(/outside/data.txt)"]);
    expect(view.bodyInset).toBe(1);
  });

  it("shows the host a fetch reaches over its framed address", () => {
    const view = shown(pending("WebFetch", { url: "https://example.com" }));
    expect(view.body).toEqual(["Otherside wants to fetch content from example.com"]);
    expect(view.bodyInset).toBe(0);
    expect(view.framed).toEqual(["url: https://example.com/"]);
  });

  it("names an address it cannot read as this URL", () => {
    const view = shown(pending("WebFetch", { url: "not a url" }));
    expect(view.body).toEqual(["Otherside wants to fetch content from this URL"]);
    expect(view.framed).toEqual(["url: not a url"]);
  });

  it("hangs a fetch address past 80 cells off a dim rule", () => {
    const url = `https://example.com/${"segment/".repeat(10)}`;
    const view = shown(pending("WebFetch", { url }));
    expect(view.framed).toEqual([`│ url: ${url}`]);
  });

  it("shows an image request as its prompt, clipped, over the shape it asks for", () => {
    const prompt = [
      "Use case: stylized-concept",
      "Asset type: transparent PNG sticker",
      "Primary request: a green frog on a leaf",
      "Style/medium: clean sticker illustration",
      "Composition/framing: centered",
      "Color palette: bright greens",
      "Constraints: no text",
    ].join("\n");
    const view = shown(
      pending("GenerateImage", {
        prompt,
        size: "1024x1024",
        transparent: true,
        referenced_image_paths: ["/refs/a.png", "/refs/b.png"],
      }),
    );
    expect(view.title).toBe("Generate image");
    expect(view.question).toBe("Do you want to proceed?");
    expect(view.bodyInset).toBe(2);
    expect(view.body).toEqual([
      "Use case: stylized-concept",
      "Asset type: transparent PNG sticker",
      "Primary request: a green frog on a leaf",
      "Style/medium: clean sticker illustration",
      "Composition/framing: centered",
      "… +2 lines",
      "1024x1024 · transparent · 2 reference images",
    ]);
  });

  it("wraps a one-line image prompt as prose and names reused conversation images", () => {
    const prompt = "a bright green frog with a lime-green leaf, drawn as a polished sticker";
    const request = pending("GenerateImage", { prompt, num_last_images_to_include: 1 });
    const body = toolPresentation(request, 42).body.map((line) => stripAnsi(line).trimEnd());
    expect(body).toEqual([
      "a bright green frog with a lime-green",
      "leaf, drawn as a polished sticker",
      "1 reference image",
    ]);
  });

  it("shows a search as the call and what it looks for", () => {
    const view = shown(pending("WebSearch", { query: "bun release" }));
    expect(view.title).toBe("Tool use");
    expect(view.body).toEqual([
      'Web Search("bun release")',
      "│ Otherside wants to search the web for: bun release",
    ]);
  });
});

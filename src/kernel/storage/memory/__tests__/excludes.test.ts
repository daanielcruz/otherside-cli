import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { collectMemoryFiles } from "@/kernel/storage/memory/loader.ts";
import { createMemoryFixture, type MemoryFixture } from "./fixture.ts";

let fixture: MemoryFixture;

beforeEach(() => {
  fixture = createMemoryFixture();
});

afterEach(() => {
  fixture.cleanup();
});

function excludeInUserSettings(patterns: string[]): void {
  fixture.write("config/settings.json", JSON.stringify({ instructionFileExcludes: patterns }));
}

function loaded(): [string, string][] {
  return collectMemoryFiles(fixture.project).map((file) => [file.path, file.scope]);
}

describe("instructionFileExcludes", () => {
  it("leaves an excluded file out and lets the directory's next file take its place", () => {
    excludeInUserSettings([join(fixture.project, "OTHERSIDE.md")]);
    fixture.write("workspace/OTHERSIDE.md", "excluded");
    const claude = fixture.write("workspace/CLAUDE.md", "second");
    expect(loaded()).toEqual([[claude, "project"]]);
  });

  it("matches globs across hidden folders, rules and imports", () => {
    excludeInUserSettings(["**/.otherside/rules/**", "**/notes.md"]);
    fixture.write("workspace/.otherside/rules/style.md", "rule");
    const main = fixture.write("workspace/OTHERSIDE.md", "main @notes.md");
    fixture.write("workspace/notes.md", "imported");
    expect(loaded()).toEqual([[main, "project"]]);
  });

  it("never skips managed policy instructions", () => {
    excludeInUserSettings(["**/*.md"]);
    const managed = fixture.write("policy/OTHERSIDE.md", "policy");
    fixture.write("config/OTHERSIDE.md", "user");
    fixture.write("workspace/OTHERSIDE.md", "project");
    expect(loaded()).toEqual([[managed, "managed"]]);
  });

  it("reads patterns from the project's own settings too", () => {
    fixture.write(
      "workspace/.otherside/settings.json",
      JSON.stringify({ instructionFileExcludes: ["**/CLAUDE.local.md"] }),
    );
    const main = fixture.write("workspace/OTHERSIDE.md", "project");
    fixture.write("workspace/CLAUDE.local.md", "private");
    expect(loaded()).toEqual([[main, "project"]]);
  });

  it("matches a pattern written through a linked directory", () => {
    const linked = join(fixture.root, "linked-workspace");
    symlinkSync(fixture.project, linked);
    excludeInUserSettings([join(linked, "OTHERSIDE.md")]);
    fixture.write("workspace/OTHERSIDE.md", "excluded");
    expect(loaded()).toEqual([]);
  });
});

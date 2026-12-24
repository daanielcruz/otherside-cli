import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { loadNestedMemoryForPath } from "@/kernel/storage/memory/nested.ts";
import { createMemoryFixture, type MemoryFixture } from "./fixture.ts";

let fixture: MemoryFixture;

beforeEach(() => {
  fixture = createMemoryFixture();
});

afterEach(() => {
  fixture.cleanup();
});

function nestedPaths(relativeTarget: string): string[] {
  return loadNestedMemoryForPath(join(fixture.project, relativeTarget), fixture.project).map(
    (file) => file.path,
  );
}

describe("instruction files below the working directory", () => {
  it("loads every directory between cwd and the file, outermost first", () => {
    const outer = fixture.write("workspace/app/OTHERSIDE.md", "app rules");
    const inner = fixture.write("workspace/app/pkg/CLAUDE.md", "pkg rules");
    fixture.write("workspace/app/pkg/main.ts", "");
    expect(nestedPaths("app/pkg/main.ts")).toEqual([outer, inner]);
  });

  it("applies the same precedence in a nested directory", () => {
    const winner = fixture.write("workspace/app/OTHERSIDE.md", "primary");
    fixture.write("workspace/app/CLAUDE.md", "second");
    fixture.write("workspace/app/AGENTS.md", "third");
    expect(nestedPaths("app/main.ts")).toEqual([winner]);
  });

  it("follows imports inside a nested AGENTS.md", () => {
    const agents = fixture.write("workspace/app/AGENTS.md", "See @notes.md");
    const notes = fixture.write("workspace/app/notes.md", "notes body");
    const files = loadNestedMemoryForPath(join(fixture.project, "app/x.ts"), fixture.project);
    expect(files.map((file) => [file.path, file.parent])).toEqual([
      [agents, undefined],
      [notes, agents],
    ]);
  });

  it("uses a nested AGENTS.md only while the project walk has no other instruction file", () => {
    const agents = fixture.write("workspace/app/AGENTS.md", "app agents");
    const claude = fixture.write("workspace/app/pkg/CLAUDE.md", "pkg rules");
    fixture.write("workspace/app/pkg/AGENTS.md", "pkg agents");
    expect(nestedPaths("app/pkg/main.ts")).toEqual([agents, claude]);

    fixture.write("workspace/OTHERSIDE.md", "project rules");
    expect(nestedPaths("app/pkg/main.ts")).toEqual([claude]);
  });

  it("leaves cwd's own files and anything outside cwd alone", () => {
    fixture.write("workspace/OTHERSIDE.md", "already loaded at start");
    fixture.write("elsewhere/AGENTS.md", "outside");
    expect(nestedPaths("main.ts")).toEqual([]);
    expect(loadNestedMemoryForPath(join(fixture.root, "elsewhere/x.ts"), fixture.project)).toEqual(
      [],
    );
  });

  it("adds conditional rules whose globs match the file", () => {
    const rootRule = fixture.write(
      "workspace/.otherside/rules/ts.md",
      '---\npaths:\n  - "src/**/*.ts"\n---\nts rule',
    );
    fixture.write("workspace/.otherside/rules/css.md", '---\npaths: "**/*.css"\n---\ncss rule');
    const nestedRule = fixture.write(
      "workspace/src/.otherside/rules/any.md",
      '---\npaths: "*.ts"\n---\nnested rule',
    );
    const files = loadNestedMemoryForPath(join(fixture.project, "src/a/b.ts"), fixture.project);
    expect(files.map((file) => [file.path, file.globs])).toEqual([
      [nestedRule, ["*.ts"]],
      [rootRule, ["src/**/*.ts"]],
    ]);
  });

  it("adds matching user rules relative to cwd", () => {
    const userRule = fixture.write("config/rules/md.md", "---\npaths: docs\n---\ndocs rule");
    expect(nestedPaths("docs/guide/intro.md")).toEqual([userRule]);
    expect(nestedPaths("src/intro.md")).toEqual([]);
  });
});

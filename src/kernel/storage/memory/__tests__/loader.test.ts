import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { collectMemoryFiles } from "@/kernel/storage/memory/loader.ts";
import type { MemoryFile } from "@/kernel/storage/memory/types.ts";
import { createMemoryFixture, type MemoryFixture } from "./fixture.ts";

let fixture: MemoryFixture;

function tempVolumeIgnoresCase(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "otherside-case-"));
  try {
    writeFileSync(join(dir, "probe"), "");
    return existsSync(join(dir, "PROBE"));
  } finally {
    removeScratch(dir);
  }
}

beforeEach(() => {
  fixture = createMemoryFixture();
});

afterEach(() => {
  fixture.cleanup();
});

function projectSide(files: MemoryFile[]): MemoryFile[] {
  return files.filter((file) => file.scope === "project" || file.scope === "local");
}

function loadedPaths(cwd = fixture.project): string[] {
  return projectSide(collectMemoryFiles(cwd)).map((file) => file.path);
}

describe("instruction file precedence per directory", () => {
  it("loads only OTHERSIDE.md when all three are present", () => {
    const winner = fixture.write("workspace/OTHERSIDE.md", "primary rules");
    fixture.write("workspace/CLAUDE.md", "second rules");
    fixture.write("workspace/AGENTS.md", "third rules");

    const files = projectSide(collectMemoryFiles(fixture.project));
    expect(files.map((file) => file.path)).toEqual([winner]);
    expect(files[0]?.content).toBe("primary rules");
  });

  it("loads CLAUDE.md over AGENTS.md", () => {
    const winner = fixture.write("workspace/CLAUDE.md", "second rules");
    fixture.write("workspace/AGENTS.md", "third rules");
    expect(loadedPaths()).toEqual([winner]);
  });

  it("loads AGENTS.md when it is the only instruction file", () => {
    const only = fixture.write("workspace/AGENTS.md", "agents rules");
    const files = projectSide(collectMemoryFiles(fixture.project));
    expect(files).toEqual([{ path: only, content: "agents rules", scope: "project" }]);
  });

  it("decides each ancestor directory on its own, outermost first", () => {
    const outer = fixture.write("workspace/CLAUDE.md", "outer");
    fixture.write("workspace/AGENTS.md", "outer shadowed");
    const middle = fixture.write("workspace/app/.claude/CLAUDE.md", "middle");
    const inner = fixture.write("workspace/app/pkg/OTHERSIDE.md", "inner");
    fixture.write("workspace/app/pkg/CLAUDE.md", "inner shadowed");

    expect(loadedPaths(join(fixture.project, "app", "pkg"))).toEqual([outer, middle, inner]);
  });

  it("lets an empty higher file claim the directory from a lower one", () => {
    fixture.write("workspace/OTHERSIDE.md", "  \n");
    fixture.write("workspace/CLAUDE.md", "never loaded");
    expect(loadedPaths()).toEqual([]);
  });

  it("follows a link to a sibling file once", () => {
    const target = fixture.write("workspace/AGENTS.md", "shared rules");
    symlinkSync(target, join(fixture.project, "CLAUDE.md"));
    const files = projectSide(collectMemoryFiles(fixture.project));
    expect(files).toEqual([
      { path: join(fixture.project, "CLAUDE.md"), content: "shared rules", scope: "project" },
    ]);
  });
});

describe("AGENTS.md as the project-wide fallback", () => {
  it("loads AGENTS.md in every directory of a project with no other instruction file", () => {
    const outer = fixture.write("workspace/AGENTS.md", "outer");
    const rule = fixture.write("workspace/.otherside/rules/style.md", "style rule");
    const inner = fixture.write("workspace/app/AGENTS.md", "inner");
    expect(loadedPaths(join(fixture.project, "app"))).toEqual([outer, rule, inner]);
  });

  it("drops every AGENTS.md once any directory on the walk has a higher file", () => {
    fixture.write("workspace/AGENTS.md", "outer agents");
    const inner = fixture.write("workspace/app/.otherside/OTHERSIDE.md", "inner");
    fixture.write("workspace/app/pkg/AGENTS.md", "innermost agents");
    expect(loadedPaths(join(fixture.project, "app", "pkg"))).toEqual([inner]);
  });

  it("treats a private local file as the project's own instructions", () => {
    fixture.write("workspace/AGENTS.md", "agents");
    const local = fixture.write("workspace/CLAUDE.local.md", "private");
    expect(loadedPaths()).toEqual([local]);
  });

  it("is not held back by the user's own instruction file", () => {
    fixture.write("config/OTHERSIDE.md", "user body");
    const agents = fixture.write("workspace/AGENTS.md", "agents");
    expect(loadedPaths()).toEqual([agents]);
  });

  it("is not held back by an empty higher file", () => {
    fixture.write("workspace/OTHERSIDE.md", "  \n");
    const agents = fixture.write("workspace/AGENTS.md", "agents");
    expect(loadedPaths()).toEqual([agents]);
  });
});

describe("hidden-folder instruction files", () => {
  it("ranks .otherside/OTHERSIDE.md after OTHERSIDE.md and before CLAUDE.md", () => {
    fixture.write("workspace/OTHERSIDE.md", "primary");
    fixture.write("workspace/.otherside/OTHERSIDE.md", "hidden primary");
    expect(loadedPaths()).toEqual([join(fixture.project, "OTHERSIDE.md")]);

    fixture.cleanup();
    fixture = createMemoryFixture();
    const hidden = fixture.write("workspace/.otherside/OTHERSIDE.md", "hidden primary");
    fixture.write("workspace/CLAUDE.md", "second");
    expect(loadedPaths()).toEqual([hidden]);
  });

  it("ranks .claude/CLAUDE.md after CLAUDE.md and before AGENTS.md", () => {
    const hidden = fixture.write("workspace/.claude/CLAUDE.md", "hidden second");
    fixture.write("workspace/AGENTS.md", "third");
    expect(loadedPaths()).toEqual([hidden]);
  });

  it("matches the hidden folder's name exactly", () => {
    fixture.write("workspace/.Otherside/OTHERSIDE.md", "wrong folder case");
    const exact = fixture.write("workspace/CLAUDE.md", "second");
    expect(loadedPaths()).toEqual([exact]);
  });

  it("leaves a project's .otherside/OTHERSIDE.md to the user scope when it is the config root", () => {
    process.env.OTHERSIDE_CONFIG_DIR = join(fixture.project, ".otherside");
    const user = fixture.write("workspace/.otherside/OTHERSIDE.md", "user body");
    const project = fixture.write("workspace/CLAUDE.md", "project body");
    expect(collectMemoryFiles(fixture.project).map((file) => [file.path, file.scope])).toEqual([
      [user, "user"],
      [project, "project"],
    ]);
  });
});

describe("instruction file names are matched exactly", () => {
  it("ignores names that differ only in case, on any filesystem", () => {
    fixture.write("workspace/agents.md", "lowercase");
    fixture.write("workspace/Claude.md", "mixed case");
    expect(loadedPaths()).toEqual([]);
  });

  it("falls through a wrongly cased name to the next exact one", () => {
    fixture.write("workspace/claude.md", "lowercase");
    const exact = fixture.write("workspace/AGENTS.md", "exact");
    const files = projectSide(collectMemoryFiles(fixture.project));
    expect(files.map((file) => [file.path, file.content])).toEqual([[exact, "exact"]]);
  });

  it.if(tempVolumeIgnoresCase())(
    "on a case-insensitive volume, a file a probe for CLAUDE.md would find still does not count",
    () => {
      fixture.write("workspace/claude.md", "lowercase");
      expect(existsSync(join(fixture.project, "CLAUDE.md"))).toBe(true);
      expect(loadedPaths()).toEqual([]);
    },
  );
});

describe("imports", () => {
  it("lists a file imported from AGENTS.md after it, naming its parent", () => {
    const agents = fixture.write(
      "workspace/AGENTS.md",
      "Read @docs/guide.md first.\n\n`@docs/ignored.md` stays code.",
    );
    const guide = fixture.write("workspace/docs/guide.md", "guide body");
    fixture.write("workspace/docs/ignored.md", "never loaded");

    expect(projectSide(collectMemoryFiles(fixture.project))).toEqual([
      {
        path: agents,
        content: "Read @docs/guide.md first.\n\n`@docs/ignored.md` stays code.",
        scope: "project",
      },
      { path: guide, content: "guide body", scope: "project", parent: agents },
    ]);
  });

  it("does not follow a project import outside the working directory", () => {
    fixture.write("workspace/AGENTS.md", "See @../outside.md");
    fixture.write("outside.md", "outside body");
    expect(loadedPaths()).toEqual([join(fixture.project, "AGENTS.md")]);
  });

  it("stops after five levels of imports", () => {
    fixture.write("workspace/OTHERSIDE.md", "@l1.md");
    for (let level = 1; level <= 6; level += 1) {
      fixture.write(`workspace/l${level}.md`, `level ${level} @l${level + 1}.md`);
    }
    expect(loadedPaths().map((path) => basename(path))).toEqual([
      "OTHERSIDE.md",
      "l1.md",
      "l2.md",
      "l3.md",
      "l4.md",
    ]);
  });
});

describe("content", () => {
  it("drops frontmatter and block HTML comments", () => {
    fixture.write(
      "workspace/AGENTS.md",
      "---\ntitle: placeholder\n---\n<!-- author note -->\nKeep this line.\n",
    );
    expect(projectSide(collectMemoryFiles(fixture.project))[0]?.content).toBe("Keep this line.");
  });
});

describe("scopes", () => {
  it("orders managed, user, project, rules and local files", () => {
    const managed = fixture.write("policy/OTHERSIDE.md", "managed body");
    const user = fixture.write("config/CLAUDE.md", "user body");
    const userRule = fixture.write("config/rules/tone.md", "user rule");
    const project = fixture.write("workspace/OTHERSIDE.md", "project body");
    const rule = fixture.write("workspace/.otherside/rules/style.md", "style rule");
    fixture.write("workspace/.otherside/rules/scoped.md", "---\npaths: src/**/*.ts\n---\nscoped");
    const local = fixture.write("workspace/OTHERSIDE.local.md", "private body");

    const files = collectMemoryFiles(fixture.project);
    expect(files.map((file) => [file.path, file.scope])).toEqual([
      [managed, "managed"],
      [user, "user"],
      [userRule, "user"],
      [project, "project"],
      [rule, "project"],
      [local, "local"],
    ]);
  });

  it("never reads AGENTS.md from the user config root", () => {
    fixture.write("config/AGENTS.md", "user agents");
    expect(collectMemoryFiles(fixture.project).filter((file) => file.scope === "user")).toEqual([]);
  });

  it("takes CLAUDE.local.md when there is no OTHERSIDE.local.md", () => {
    const local = fixture.write("workspace/CLAUDE.local.md", "private body");
    expect(loadedPaths()).toEqual([local]);
  });

  it("loads a project directory's local file beside its instruction file", () => {
    mkdirSync(join(fixture.project, "app"));
    const project = fixture.write("workspace/OTHERSIDE.md", "project");
    const local = fixture.write("workspace/OTHERSIDE.local.md", "private");
    expect(loadedPaths(join(fixture.project, "app"))).toEqual([project, local]);
  });
});

describe("directories given with --add-dir", () => {
  const ENV = "OTHERSIDE_ADDITIONAL_DIRECTORIES_INSTRUCTIONS";
  let savedDirs: string | undefined;
  let savedGate: string | undefined;

  beforeEach(() => {
    savedDirs = process.env.OTHERSIDE_CLI_ADD_DIRS;
    savedGate = process.env[ENV];
  });

  afterEach(() => {
    if (savedDirs === undefined) delete process.env.OTHERSIDE_CLI_ADD_DIRS;
    else process.env.OTHERSIDE_CLI_ADD_DIRS = savedDirs;
    if (savedGate === undefined) delete process.env[ENV];
    else process.env[ENV] = savedGate;
  });

  function addDirectory(relativePath: string): string {
    const dir = join(fixture.root, relativePath);
    mkdirSync(dir, { recursive: true });
    process.env.OTHERSIDE_CLI_ADD_DIRS = JSON.stringify([dir]);
    return dir;
  }

  it("load only when opted in, after the project's own files", () => {
    addDirectory("extra");
    const project = fixture.write("workspace/OTHERSIDE.md", "project");
    const extra = fixture.write("extra/.claude/CLAUDE.md", "extra");
    const extraRule = fixture.write("extra/.otherside/rules/style.md", "extra rule");
    const extraLocal = fixture.write("extra/OTHERSIDE.local.md", "extra private");
    expect(loadedPaths()).toEqual([project]);

    process.env[ENV] = "1";
    expect(loadedPaths()).toEqual([project, extra, extraRule, extraLocal]);
  });

  it("never fall back to AGENTS.md", () => {
    addDirectory("extra");
    process.env[ENV] = "1";
    fixture.write("extra/AGENTS.md", "extra agents");
    const project = fixture.write("workspace/AGENTS.md", "project agents");
    expect(loadedPaths()).toEqual([project]);
  });
});

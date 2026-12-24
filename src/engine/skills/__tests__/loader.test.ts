import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { basename, dirname, join, resolve } from "node:path";
import { registerBundledSkills } from "@/engine/corpus.ts";
import {
  type LoaderFS,
  loadProjectCommandsFromDirectory,
  loadSkillFromMarkdown,
} from "@/engine/skills/loader.ts";
import {
  clear,
  get,
  list,
  replaceSnapshot,
  type SkillRegistrySnapshot,
  snapshot,
} from "@/engine/skills/registry.ts";

describe("loadProjectCommandsFromDirectory", () => {
  const dir = resolve("mock-dir");
  const mockFiles = new Map<string, string>();
  const mockDirs = new Set<string>();

  beforeEach(() => {
    clear();
    mockFiles.clear();
    mockDirs.clear();
    mockDirs.add(dir);
  });

  const mockFs: LoaderFS = {
    readdirSync: (path: string) => {
      if (!mockDirs.has(path)) {
        throw new Error("ENOENT");
      }
      const entries: string[] = [];
      for (const filePath of mockFiles.keys()) {
        if (dirname(filePath) === path) {
          entries.push(basename(filePath));
        }
      }
      return entries;
    },
    statSync: (path: string) => {
      if (mockDirs.has(path)) {
        return { isFile: () => false, isDirectory: () => true };
      }
      if (mockFiles.has(path)) {
        return { isFile: () => true, isDirectory: () => false };
      }
      throw new Error("ENOENT");
    },
    readFileSync: (path: string, encoding: "utf8") => {
      const content = mockFiles.get(path);
      if (content === undefined) {
        throw new Error("ENOENT");
      }
      return content;
    },
  };

  it("registers a project command as user-invocable but NOT model-invocable", () => {
    mockFiles.set(
      join(dir, "deploy.md"),
      "---\ndescription: Deploy the app\nargument-hint: <env>\n---\nDeploy to $ARGUMENTS.",
    );
    const count = loadProjectCommandsFromDirectory(dir, mockFs);
    expect(count).toBe(1);
    const cmd = get("deploy");
    expect(cmd?.userInvocable).toBe(true);
    expect(cmd?.modelInvocable).toBe(false);
    expect(cmd?.body).toContain("Deploy to $ARGUMENTS.");
  });

  it("forces modelInvocable:false even if the file requests modelInvocable:true", () => {
    mockFiles.set(join(dir, "x.md"), "---\nmodelInvocable: true\n---\nbody");
    loadProjectCommandsFromDirectory(dir, mockFs);
    expect(get("x")?.modelInvocable).toBe(false);
  });

  it("returns 0 for a missing directory", () => {
    expect(loadProjectCommandsFromDirectory(join(dir, "nope"), mockFs)).toBe(0);
  });
});

describe("what a forked skill's agent starts from", () => {
  const skillFile = (frontmatter: string) => `---\n${frontmatter}\n---\nConsolidate memories.`;

  it("starts from the conversation when a forked skill says forkFrom: conversation", () => {
    const skill = loadSkillFromMarkdown(
      "probe",
      skillFile("context: fork\nforkFrom: conversation"),
    );
    expect(skill.forkStart).toBe("conversation");
  });

  it("names no start of its own without the key, which means its instructions alone", () => {
    const skill = loadSkillFromMarkdown("probe", skillFile("context: fork"));
    expect(skill.context).toBe("fork");
    expect(skill.forkStart).toBeUndefined();
  });

  it("ignores the key on a skill that does not fork", () => {
    const skill = loadSkillFromMarkdown("probe", skillFile("forkFrom: conversation"));
    expect(skill.context).toBe("inline");
    expect(skill.forkStart).toBeUndefined();
  });

  it("ignores a value it does not know", () => {
    const skill = loadSkillFromMarkdown("probe", skillFile("context: fork\nforkFrom: everything"));
    expect(skill.forkStart).toBeUndefined();
  });
});

describe("the bundled dream skill", () => {
  let priorSkills: SkillRegistrySnapshot;

  beforeEach(() => {
    priorSkills = snapshot();
    clear();
    registerBundledSkills();
  });

  afterEach(() => {
    replaceSnapshot(priorSkills);
  });

  it("runs as a fork that starts from the conversation that ran it", () => {
    const dream = get("dream");
    expect(dream?.context).toBe("fork");
    expect(dream?.forkStart).toBe("conversation");
  });

  it("is the only bundled skill that starts from the conversation", () => {
    const carrying = list().filter((skill) => skill.forkStart !== undefined);
    expect(carrying.map((skill) => skill.name)).toEqual(["dream"]);
  });
});

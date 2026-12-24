import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { gitRepositoryConcernAt, gitRepositoryConcernReason } from "../git-repository.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) removeScratch(root);
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "git-repository-"));
  roots.push(root);
  return root;
}

function write(path: string, text: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function gitDirectory(path: string, config = ""): void {
  mkdirSync(join(path, "objects"), { recursive: true });
  mkdirSync(join(path, "refs"), { recursive: true });
  write(join(path, "HEAD"), "ref: refs/heads/main\n");
  write(join(path, "config"), `[core]\n\trepositoryformatversion = 0\n${config}`);
}

describe("gitRepositoryConcernAt", () => {
  it("finds nothing to ask about in a plain repository or outside any repository", () => {
    const root = scratch();
    gitDirectory(join(root, "repo", ".git"), "\tfsmonitor = true\n[user]\n\tname = placeholder\n");
    mkdirSync(join(root, "repo", "src"));
    mkdirSync(join(root, "elsewhere"));
    expect(gitRepositoryConcernAt(join(root, "repo", "src"))).toBeNull();
    expect(gitRepositoryConcernAt(join(root, "elsewhere"))).toBeNull();
  });

  it("reads no configuration: settings that start a program, include a file or move the work tree ask nothing", () => {
    const configs = [
      '[filter "lfs"]\n\tclean = ./clean.sh\n',
      "[diff]\n\texternal = ./diff.sh\n",
      '[diff "drv"]\n\ttextconv = ./conv.sh\n',
      "[gpg]\n\tprogram = ./gpg.sh\n",
      '[hook "lint"]\n\tcommand = ./lint.sh\n',
      "[include]\n\tpath = ../other.ini\n",
      `\tworktree = ${scratch()}\n`,
      "\tfsmonitor = ./watch.sh\n\thooksPath = .husky/_\n",
      "[core\n",
    ];
    for (const config of configs) {
      const root = scratch();
      gitDirectory(join(root, ".git"), config);
      expect(gitRepositoryConcernAt(root)).toBeNull();
    }
  });

  it("reads no submodule, linked or nested repository either", () => {
    const root = scratch();
    gitDirectory(join(root, ".git"));
    gitDirectory(join(root, ".git", "modules", "one"), "[diff]\n\texternal = ./diff.sh\n");
    gitDirectory(join(root, "inner", ".git"), "[diff]\n\texternal = ./diff.sh\n");
    write(join(root, ".git", "config.worktree"), "[diff]\n\texternal = ./diff.sh\n");
    expect(gitRepositoryConcernAt(root)).toBeNull();
  });

  it("states the directory in the reason", () => {
    const bare = scratch();
    gitDirectory(bare);
    const concern = gitRepositoryConcernAt(bare);
    expect(concern && gitRepositoryConcernReason(concern)).toBe(
      `This directory holds Git repository files outside a .git directory (${concern && "path" in concern ? concern.path : ""})`,
    );
  });

  it("counts repository files outside a .git directory, up to the first trusted .git", () => {
    const bare = scratch();
    gitDirectory(bare, "\tbare = true\n");
    expect(gitRepositoryConcernAt(bare)?.kind).toBe("bare layout");
    mkdirSync(join(bare, "sub"));
    expect(gitRepositoryConcernAt(join(bare, "sub"))?.kind).toBe("bare layout");

    const root = scratch();
    gitDirectory(join(root, ".git"));
    mkdirSync(join(root, "src", "refs"), { recursive: true });
    expect(gitRepositoryConcernAt(root)).toBeNull();
    expect(gitRepositoryConcernAt(join(root, "src"))?.kind).toBe("bare layout");
    write(join(root, "docs", "HEAD"), "notes\n");
    expect(gitRepositoryConcernAt(join(root, "docs"))?.kind).toBe("bare layout");
  });

  it("trusts a .git link to a .git directory outside the tree", () => {
    const root = scratch();
    gitDirectory(join(root, "store", ".git"), "[diff]\n\texternal = ./diff.sh\n");
    mkdirSync(join(root, "work"));
    symlinkSync(join(root, "store", ".git"), join(root, "work", ".git"));
    expect(gitRepositoryConcernAt(join(root, "work"))).toBeNull();
  });

  it("counts a .git that points into the tree, outside any .git directory, or nowhere", () => {
    const linked = scratch();
    gitDirectory(join(linked, "store"));
    mkdirSync(join(linked, "work"));
    symlinkSync(join(linked, "store"), join(linked, "work", ".git"));
    expect(gitRepositoryConcernAt(join(linked, "work"))?.kind).toBe("redirect");

    const inside = scratch();
    gitDirectory(join(inside, "vendor", ".git"));
    write(join(inside, ".git"), "gitdir: vendor/.git\n");
    expect(gitRepositoryConcernAt(inside)?.kind).toBe("redirect");

    const missing = scratch();
    write(join(missing, ".git"), "gitdir: ../absent/.git\n");
    expect(gitRepositoryConcernAt(missing)?.kind).toBe("redirect");

    const binary = scratch();
    write(join(binary, ".git"), "gitdir: x\0\n");
    expect(gitRepositoryConcernAt(binary)?.kind).toBe("redirect");
  });
});

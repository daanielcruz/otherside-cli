import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configPath,
  loadConfigSync,
  projectConfigKey,
  updateConfig,
} from "@/kernel/config/config.ts";
import {
  clearPathTrusted,
  isOwnKeyTrusted,
  isPathTrusted,
  setPathTrusted,
  trustKeyFor,
} from "@/kernel/config/project-trust.ts";
import { canonicalizeCwd } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

describe("project trust keys", () => {
  let root: string;
  let priorConfigDir: string | undefined;

  beforeEach(() => {
    root = canonicalizeCwd(mkdtempSync(join(tmpdir(), "otherside-trust-")));
    priorConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  });

  afterEach(() => {
    if (priorConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = priorConfigDir;
    removeScratch(root);
  });

  it("inherits trust for children of a trusted root", async () => {
    await setPathTrusted(root);
    const child = join(root, "child");
    mkdirSync(child, { recursive: true });
    expect(isPathTrusted(child)).toBe(true);
  });

  it("matches Windows trust keys case-insensitively", async () => {
    if (process.platform !== "win32") return;
    await setPathTrusted(root);
    const flipped = root.replace(/[A-Za-z]/g, (ch) =>
      ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase(),
    );
    expect(isPathTrusted(flipped)).toBe(true);
    const child = join(flipped, "nested");
    mkdirSync(canonicalizeCwd(join(root, "nested")), { recursive: true });
    expect(isPathTrusted(child)).toBe(true);
  });
});

describe("where a folder's trust is kept", () => {
  let root: string;
  let repo: string;
  let priorConfigDir: string | undefined;

  function git(cwd: string, ...args: string[]): void {
    const result = spawnSync("git", args, { cwd, stdio: "ignore" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed`);
  }

  function savedKeys(): string[] {
    return Object.keys(loadConfigSync().projects ?? {});
  }

  beforeEach(() => {
    root = canonicalizeCwd(mkdtempSync(join(tmpdir(), "otherside-trust-key-")));
    repo = join(root, "repo");
    mkdirSync(join(repo, "src", "deep"), { recursive: true });
    git(repo, "init", "-q");
    priorConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  });

  afterEach(() => {
    if (priorConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = priorConfigDir;
    removeScratch(root);
  });

  it("saves trust for a folder in a repository at the repository's root", async () => {
    await setPathTrusted(join(repo, "src"));
    expect(savedKeys()).toEqual([projectConfigKey(repo)]);
    expect(isPathTrusted(repo)).toBe(true);
    expect(isPathTrusted(join(repo, "src", "deep"))).toBe(true);
  });

  it("reads ancestors only within the repository", async () => {
    await updateConfig((cfg) => {
      cfg.projects = {
        [root]: { trustAccepted: true },
        [join(repo, "src")]: { trustAccepted: true },
      };
    });
    expect(isPathTrusted(repo)).toBe(false);
    expect(isPathTrusted(join(repo, "src", "deep"))).toBe(true);
    const outside = join(root, "plain", "child");
    mkdirSync(outside, { recursive: true });
    expect(isPathTrusted(outside)).toBe(true);
  });

  it("gives a linked worktree outside the checkout's folder the checkout's trust", async () => {
    writeFileSync(join(repo, "README"), "placeholder\n");
    git(repo, "add", "README");
    git(
      repo,
      "-c",
      "user.name=placeholder",
      "-c",
      "user.email=placeholder@example.invalid",
      "commit",
      "-qm",
      "init",
    );
    const worktree = join(root, "elsewhere", "feature");
    git(repo, "worktree", "add", "-q", "-b", "feature", worktree);
    expect(isPathTrusted(worktree)).toBe(false);
    await setPathTrusted(repo);
    expect(isPathTrusted(worktree)).toBe(true);
    expect(isPathTrusted(join(worktree, "README"))).toBe(true);
  });

  it("saves trust for a linked worktree at the checkout it belongs to", async () => {
    writeFileSync(join(repo, "README"), "placeholder\n");
    git(repo, "add", "README");
    git(
      repo,
      "-c",
      "user.name=placeholder",
      "-c",
      "user.email=placeholder@example.invalid",
      "commit",
      "-qm",
      "init",
    );
    const worktree = join(root, "elsewhere", "feature");
    git(repo, "worktree", "add", "-q", "-b", "feature", worktree);
    await setPathTrusted(worktree);
    expect(savedKeys()).toEqual([projectConfigKey(repo)]);
  });

  it("does not let a folder borrow a checkout's trust by pointing its .git at it", async () => {
    writeFileSync(join(repo, "README"), "placeholder\n");
    git(repo, "add", "README");
    git(
      repo,
      "-c",
      "user.name=placeholder",
      "-c",
      "user.email=placeholder@example.invalid",
      "commit",
      "-qm",
      "init",
    );
    git(repo, "worktree", "add", "-q", "-b", "feature", join(root, "elsewhere", "feature"));
    await setPathTrusted(repo);
    const borrower = join(root, "borrower");
    mkdirSync(borrower);
    writeFileSync(
      join(borrower, ".git"),
      `gitdir: ${join(repo, ".git", "worktrees", "feature")}\n`,
    );
    expect(isPathTrusted(borrower)).toBe(false);
  });

  it("names the checkout as the key of a sub-folder and of a linked worktree", () => {
    writeFileSync(join(repo, "README"), "placeholder\n");
    git(repo, "add", "README");
    git(
      repo,
      "-c",
      "user.name=placeholder",
      "-c",
      "user.email=placeholder@example.invalid",
      "commit",
      "-qm",
      "init",
    );
    const worktree = join(root, "elsewhere", "feature");
    git(repo, "worktree", "add", "-q", "-b", "feature", worktree);
    expect(trustKeyFor(join(repo, "src", "deep"))).toBe(projectConfigKey(repo));
    expect(trustKeyFor(worktree)).toBe(projectConfigKey(repo));
    const plain = join(root, "plain");
    mkdirSync(plain);
    expect(trustKeyFor(plain)).toBe(projectConfigKey(plain));
  });

  it("stops trusting a sub-folder's checkout, keeping the rest of its settings", async () => {
    await updateConfig((cfg) => {
      cfg.projects = { [projectConfigKey(repo)]: { trustAccepted: true, mcpTrustAccepted: false } };
    });
    expect(isOwnKeyTrusted(join(repo, "src"))).toBe(true);
    await clearPathTrusted(join(repo, "src", "deep"));
    expect(isPathTrusted(repo)).toBe(false);
    expect(isOwnKeyTrusted(repo)).toBe(false);
    expect(loadConfigSync().projects?.[projectConfigKey(repo)]).toEqual({
      mcpTrustAccepted: false,
    });
  });

  it("tells trust through the folder's own key from trust through a folder above it", async () => {
    const parent = join(root, "plain");
    const child = join(parent, "child");
    mkdirSync(child, { recursive: true });
    await setPathTrusted(parent);
    expect(isPathTrusted(child)).toBe(true);
    expect(isOwnKeyTrusted(child)).toBe(false);
    expect(isOwnKeyTrusted(parent)).toBe(true);
  });

  it("never removes the trust of a folder above the key", async () => {
    const parent = join(root, "plain");
    const child = join(parent, "child");
    mkdirSync(child, { recursive: true });
    await setPathTrusted(parent);
    await setPathTrusted(child);
    await clearPathTrusted(child);
    expect(isOwnKeyTrusted(child)).toBe(false);
    expect(isPathTrusted(child)).toBe(true);
    expect(isOwnKeyTrusted(parent)).toBe(true);
  });

  it("leaves the settings file alone when the key holds no trust", async () => {
    await clearPathTrusted(repo);
    expect(existsSync(configPath())).toBe(false);
  });

  it("keeps the home folder's trust for the session only, never covering what is under it", () => {
    const home = join(root, "home");
    mkdirSync(join(home, "child"), { recursive: true });
    const probe = `
      import { clearPathTrusted, isOwnKeyTrusted, isPathTrusted, setPathTrusted } from ${JSON.stringify(join(import.meta.dir, "..", "project-trust.ts"))};
      import { updateConfig, loadConfigSync } from ${JSON.stringify(join(import.meta.dir, "..", "config.ts"))};
      const home = ${JSON.stringify(home)};
      const before = isPathTrusted(home);
      await setPathTrusted(home);
      const saved = Object.keys(loadConfigSync().projects ?? {});
      const afterHome = isPathTrusted(home);
      const child = isPathTrusted(home + "/child");
      await updateConfig((cfg) => { cfg.projects = { [home]: { trustAccepted: true } }; });
      const coveredByStoredHome = isPathTrusted(home + "/child");
      await updateConfig((cfg) => { cfg.projects = {}; });
      const ownKey = isOwnKeyTrusted(home);
      await clearPathTrusted(home);
      const afterClear = isPathTrusted(home);
      console.log(JSON.stringify({ before, saved, afterHome, child, coveredByStoredHome, ownKey, afterClear }));
    `;
    const result = spawnSync(process.execPath, ["-e", probe], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        OTHERSIDE_CONFIG_DIR: join(root, "config"),
      },
      encoding: "utf8",
    });
    expect(JSON.parse(result.stdout.trim())).toEqual({
      before: false,
      saved: [],
      afterHome: true,
      child: false,
      coveredByStoredHome: false,
      ownKey: true,
      afterClear: false,
    });
  });
});

describe("keeping a folder's trust", () => {
  let root: string;
  let priorConfigDir: string | undefined;
  const projectTrust = JSON.stringify(join(import.meta.dir, "..", "project-trust.ts"));
  const config = JSON.stringify(join(import.meta.dir, "..", "config.ts"));

  function runProbe(source: string, env: Record<string, string> = {}): string {
    const result = spawnSync(process.execPath, ["-e", source], {
      env: { ...process.env, OTHERSIDE_CONFIG_DIR: join(root, "config"), ...env },
      encoding: "utf8",
    });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  }

  beforeEach(() => {
    root = canonicalizeCwd(mkdtempSync(join(tmpdir(), "otherside-trust-keep-")));
    mkdirSync(join(root, "config"), { recursive: true });
    priorConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  });

  afterEach(() => {
    if (priorConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = priorConfigDir;
    removeScratch(root);
  });

  it("saves into the settings file of the configuration folder the environment names", async () => {
    const folder = join(root, "project");
    mkdirSync(folder);
    await setPathTrusted(folder);
    const saved = JSON.parse(readFileSync(join(root, "config", "settings.json"), "utf8"));
    expect(saved.projects[projectConfigKey(folder)]).toEqual({ trustAccepted: true });
  });

  it("writes through a settings file that is a link, keeping the link", async () => {
    const folder = join(root, "project");
    mkdirSync(folder);
    const target = join(root, "dotfiles", "settings.json");
    mkdirSync(join(root, "dotfiles"));
    writeFileSync(target, `${JSON.stringify({ theme: "light" }, null, 2)}\n`);
    symlinkSync(target, configPath());
    await setPathTrusted(folder);
    expect(lstatSync(configPath()).isSymbolicLink()).toBe(true);
    const saved = JSON.parse(readFileSync(target, "utf8"));
    expect(saved).toEqual({
      theme: "light",
      projects: { [projectConfigKey(folder)]: { trustAccepted: true } },
    });
    expect(isPathTrusted(folder)).toBe(true);
  });

  it("keeps the answer when the process exits right after giving it", () => {
    const folder = join(root, "project");
    mkdirSync(folder);
    runProbe(`
      import { setPathTrusted } from ${projectTrust};
      void setPathTrusted(${JSON.stringify(folder)});
      process.exit(0);
    `);
    expect(isPathTrusted(folder)).toBe(true);
  });

  it("keeps both answers when another process rewrites the settings file meanwhile", async () => {
    const other = join(root, "other");
    const folders = Array.from({ length: 12 }, (_, index) => join(root, `project-${index}`));
    for (const folder of folders) mkdirSync(folder);
    const rewriter = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
          import { updateConfig } from ${config};
          const other = ${JSON.stringify(other)};
          for (let round = 0; round < 60; round++) {
            await updateConfig((cfg) => {
              cfg.projects = { ...cfg.projects, [other]: { ...cfg.projects?.[other], lastSessionId: "round-" + round } };
              cfg.verbose = round % 2 === 0;
            });
            await Bun.sleep(2);
          }
        `,
      ],
      { env: { ...process.env, OTHERSIDE_CONFIG_DIR: join(root, "config") } },
    );
    for (const folder of folders) {
      await setPathTrusted(folder);
      await Bun.sleep(3);
    }
    expect(await rewriter.exited).toBe(0);
    for (const folder of folders) expect(isPathTrusted(folder)).toBe(true);
    expect(loadConfigSync().projects?.[other]?.lastSessionId).toBe("round-59");
  });

  it("saves a folder of a repository rooted at the home folder, keeping only the home folder itself for the session", () => {
    const home = join(root, "home");
    const notes = join(home, "notes");
    mkdirSync(notes, { recursive: true });
    spawnSync("git", ["init", "-q"], { cwd: home, stdio: "ignore" });
    const firstRun = runProbe(
      `
        import { isPathTrusted, setPathTrusted } from ${projectTrust};
        import { loadConfigSync } from ${config};
        await setPathTrusted(${JSON.stringify(home)});
        const homeSaved = Object.keys(loadConfigSync().projects ?? {});
        await setPathTrusted(${JSON.stringify(notes)});
        console.log(JSON.stringify({ homeSaved, notes: isPathTrusted(${JSON.stringify(notes)}) }));
      `,
      { HOME: home, USERPROFILE: home },
    );
    expect(JSON.parse(firstRun)).toEqual({ homeSaved: [], notes: true });
    const nextRun = runProbe(
      `
        import { isPathTrusted } from ${projectTrust};
        console.log(JSON.stringify({ notes: isPathTrusted(${JSON.stringify(notes)}) }));
      `,
      { HOME: home, USERPROFILE: home },
    );
    expect(JSON.parse(nextRun)).toEqual({ notes: true });
  });
});

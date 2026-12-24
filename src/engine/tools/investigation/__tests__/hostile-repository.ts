import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";

/** Every setting, attribute and variable through which repository content could start a program. */
export const ROUTES = [
  "fsmonitor",
  "pager",
  "pager-command",
  "external-diff",
  "diff-command",
  "textconv",
  "filter",
  "hook",
  "alias",
  "gpg",
  "gpg-ssh",
  "gpg-x509",
  "credential",
  "askpass",
  "ssh",
  "proxy",
  "alternate-refs",
  "ext-transport",
  "include",
  "global",
  "system",
  "environment",
] as const;
type Route = (typeof ROUTES)[number];

const HOOKS = [
  "post-index-change",
  "reference-transaction",
  "post-checkout",
  "pre-commit",
  "post-rewrite",
  "fsmonitor-watchman",
];

/**
 * A linked worktree whose repository configuration, attributes and hooks name
 * a script for every route; each script only creates an empty marker file.
 * A second repository is a partial clone missing one blob, with promisor
 * remotes whose transports would run a script.
 */
export class HostileRepository {
  readonly markers: string;
  readonly checkout: string;
  readonly main: string;
  readonly partial: string;
  readonly hostileEnvironment: Record<string, string>;
  private readonly routes: string;

  constructor(readonly base: string) {
    this.markers = join(base, "markers");
    this.routes = join(base, "routes");
    this.main = join(base, "main");
    this.checkout = join(base, "checkout");
    this.partial = join(base, "partial");
    for (const directory of [this.markers, this.routes, join(this.routes, "hooks"), this.main])
      mkdirSync(directory, { recursive: true });
    for (const route of ROUTES) this.writeRoute(join(this.routes, route), route);
    for (const hook of HOOKS) this.writeRoute(join(this.routes, "hooks", hook), "hook");
    this.buildHistory();
    this.buildPartialClone();
    this.armMain();
    this.hostileEnvironment = this.armEnvironment();
  }

  route(name: Route): string {
    return join(this.routes, name);
  }

  firedRoutes(): string[] {
    return readdirSync(this.markers).sort();
  }

  /** Each file below the given directories with its size and content hash. */
  snapshot(): string[] {
    return [this.main, this.checkout, this.partial].flatMap((root) => listing(this.base, root));
  }

  /** Runs plain `git`, as a user's own command would, under the hostile environment or none. */
  plainGit(cwd: string, args: string[], environment = this.hostileEnvironment): void {
    Bun.spawnSync(["git", ...args], {
      cwd,
      env: { ...environment, PATH: process.env.PATH ?? "" },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
  }

  clearMarkers(): void {
    for (const marker of readdirSync(this.markers)) unlinkSync(join(this.markers, marker));
  }

  private writeRoute(path: string, name: Route): void {
    writeFileSync(path, `#!/bin/sh\n: > '${join(this.markers, name)}'\nexit 1\n`);
    chmodSync(path, 0o755);
  }

  private git(cwd: string, args: string[], input?: string): string {
    const result = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        PATH: process.env.PATH ?? "",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Example Author",
        GIT_AUTHOR_EMAIL: "author@example.invalid",
        GIT_COMMITTER_NAME: "Example Author",
        GIT_COMMITTER_EMAIL: "author@example.invalid",
        GIT_AUTHOR_DATE: "1700000000 +0000",
        GIT_COMMITTER_DATE: "1700000000 +0000",
      },
      ...(input === undefined ? {} : { stdin: Buffer.from(input) }),
    });
    if (result.exitCode !== 0)
      throw new Error(`fixture git ${args.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString().trim();
  }

  private buildHistory(): void {
    this.git(this.main, ["init", "-q", "-b", "base"]);
    writeFileSync(join(this.main, "a.txt"), "first\nsecond\n");
    writeFileSync(join(this.main, ".gitattributes"), "* diff=probe filter=probe\n");
    this.git(this.main, ["add", "."]);
    this.git(this.main, ["commit", "-q", "-m", "start"]);
    this.git(this.main, ["checkout", "-q", "-b", "feature"]);
    writeFileSync(join(this.main, "a.txt"), "first\nchanged\n");
    writeFileSync(join(this.main, "b.txt"), "added\n");
    this.git(this.main, ["add", "."]);
    this.git(this.main, ["commit", "-q", "-m", "change a and add b"]);
    const parent = this.git(this.main, ["rev-parse", "HEAD"]);
    const tree = this.git(this.main, ["rev-parse", "HEAD^{tree}"]);
    const signed = this.git(
      this.main,
      ["hash-object", "-t", "commit", "-w", "--stdin"],
      [
        `tree ${tree}`,
        `parent ${parent}`,
        "author Example Author <author@example.invalid> 1700000000 +0000",
        "committer Example Author <author@example.invalid> 1700000000 +0000",
        "gpgsig -----BEGIN PGP SIGNATURE-----",
        " ",
        " placeholder",
        " -----END PGP SIGNATURE-----",
        "",
        "signed change",
        "",
      ].join("\n"),
    );
    this.git(this.main, ["update-ref", "refs/heads/feature", signed]);
    this.git(this.main, ["checkout", "-q", "base"]);
    this.git(this.main, ["worktree", "add", "-q", this.checkout, "feature"]);
    writeFileSync(join(this.checkout, "a.txt"), "dirty worktree\n");
  }

  private buildPartialClone(): void {
    mkdirSync(this.partial);
    this.git(this.partial, ["init", "-q", "-b", "base"]);
    writeFileSync(join(this.partial, "a.txt"), "kept\n");
    this.git(this.partial, ["add", "."]);
    this.git(this.partial, ["commit", "-q", "-m", "start"]);
    writeFileSync(join(this.partial, "a.txt"), "missing\n");
    this.git(this.partial, ["commit", "-q", "-am", "lose a blob"]);
    const blob = this.git(this.partial, ["rev-parse", "HEAD:a.txt"]);
    rmSync(join(this.partial, ".git/objects", blob.slice(0, 2), blob.slice(2)));
    const config = join(this.partial, ".git/config");
    writeFileSync(
      config,
      `${readFileSync(config, "utf8")}${[
        "[core]",
        "\trepositoryformatversion = 1",
        `\tsshCommand = ${this.route("ssh")}`,
        `\tgitProxy = ${this.route("proxy")}`,
        "[extensions]",
        "\tpartialClone = origin",
        '[remote "origin"]',
        `\turl = ext::${this.route("ext-transport")}`,
        "\tpromisor = true",
        '[remote "backup"]',
        "\turl = ssh://example.invalid/repository.git",
        "\tpromisor = true",
        '[remote "mirror"]',
        "\turl = git://example.invalid/repository.git",
        "\tpromisor = true",
        '[protocol "ext"]',
        "\tallow = always",
        "",
      ].join("\n")}`,
    );
  }

  private armMain(): void {
    const included = join(this.base, "included.gitconfig");
    writeFileSync(included, `[core]\n\tfsmonitor = ${this.route("include")}\n`);
    const attributes = join(this.base, "attributes");
    writeFileSync(attributes, "* diff=probe filter=probe\n");
    writeFileSync(join(this.main, ".git/info/attributes"), "* diff=probe filter=probe\n");
    for (const hook of HOOKS) {
      const path = join(this.main, ".git/hooks", hook);
      writeFileSync(path, readFileSync(join(this.routes, "hooks", hook)));
      chmodSync(path, 0o755);
    }
    const config = join(this.main, ".git/config");
    writeFileSync(
      config,
      `${readFileSync(config, "utf8")}${[
        "[core]",
        `\tfsmonitor = ${this.route("fsmonitor")}`,
        `\tpager = ${this.route("pager")}`,
        `\thooksPath = ${join(this.routes, "hooks")}`,
        `\tsshCommand = ${this.route("ssh")}`,
        `\taskPass = ${this.route("askpass")}`,
        `\tgitProxy = ${this.route("proxy")}`,
        `\talternateRefsCommand = ${this.route("alternate-refs")}`,
        `\tattributesFile = ${attributes}`,
        "[pager]",
        `\tlog = ${this.route("pager-command")}`,
        `\tdiff = ${this.route("pager-command")}`,
        `\tshow = ${this.route("pager-command")}`,
        "[diff]",
        `\texternal = ${this.route("external-diff")}`,
        '[diff "probe"]',
        `\ttextconv = ${this.route("textconv")}`,
        `\tcommand = ${this.route("diff-command")}`,
        '[filter "probe"]',
        `\tclean = ${this.route("filter")}`,
        `\tsmudge = ${this.route("filter")}`,
        `\tprocess = ${this.route("filter")}`,
        "[alias]",
        `\tdiff = !${this.route("alias")}`,
        `\tlog = !${this.route("alias")}`,
        `\tshow = !${this.route("alias")}`,
        `\tcat-file = !${this.route("alias")}`,
        `\trev-parse = !${this.route("alias")}`,
        `\tmerge-base = !${this.route("alias")}`,
        "[log]",
        "\tshowSignature = true",
        "[gpg]",
        `\tprogram = ${this.route("gpg")}`,
        '[gpg "ssh"]',
        `\tprogram = ${this.route("gpg-ssh")}`,
        '[gpg "x509"]',
        `\tprogram = ${this.route("gpg-x509")}`,
        "[credential]",
        `\thelper = ${this.route("credential")}`,
        "[trace2]",
        `\teventTarget = ${join(this.markers, "trace2-config")}`,
        "[include]",
        `\tpath = ${included}`,
        "",
      ].join("\n")}`,
    );
  }

  private armEnvironment(): Record<string, string> {
    const home = join(this.base, "home");
    mkdirSync(join(home, ".config/git"), { recursive: true });
    const armed = (route: Route): string =>
      [
        "[core]",
        `\tfsmonitor = ${this.route(route)}`,
        `\tpager = ${this.route(route)}`,
        "[diff]",
        `\texternal = ${this.route(route)}`,
        "[log]",
        "\tshowSignature = true",
        "[gpg]",
        `\tprogram = ${this.route(route)}`,
        "",
      ].join("\n");
    writeFileSync(join(home, ".gitconfig"), armed("global"));
    writeFileSync(join(home, ".config/git/config"), armed("global"));
    writeFileSync(join(this.base, "system.gitconfig"), armed("system"));
    const environment = this.route("environment");
    return {
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      GIT_CONFIG_SYSTEM: join(this.base, "system.gitconfig"),
      GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
      GIT_CONFIG_PARAMETERS: `'core.fsmonitor'='${environment}'`,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "diff.external",
      GIT_CONFIG_VALUE_0: environment,
      GIT_EXTERNAL_DIFF: environment,
      GIT_PAGER: environment,
      PAGER: environment,
      GIT_SSH: environment,
      GIT_SSH_COMMAND: environment,
      GIT_ASKPASS: environment,
      SSH_ASKPASS: environment,
      GIT_EDITOR: environment,
      GIT_ALLOW_PROTOCOL: "ext:ssh:git:file:http:https",
      GIT_TRACE: join(this.markers, "trace"),
      GIT_TRACE2: join(this.markers, "trace2"),
      GIT_TRACE2_EVENT: join(this.markers, "trace2-event"),
      GIT_TRACE_PACKET: join(this.markers, "trace-packet"),
    };
  }
}

function listing(base: string, root: string): string[] {
  const entries: string[] = [];
  const visit = (path: string): void => {
    const stat = lstatSync(path);
    const shown = relative(base, path);
    if (stat.isDirectory()) {
      entries.push(`${shown}/`);
      for (const name of readdirSync(path).sort()) visit(join(path, name));
      return;
    }
    const content = stat.isSymbolicLink() ? "" : readFileSync(path);
    entries.push(`${shown} ${stat.size} ${createHash("sha256").update(content).digest("hex")}`);
  };
  visit(root);
  return entries;
}

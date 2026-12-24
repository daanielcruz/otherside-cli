import { existsSync, type FSWatcher, watch } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { policySettingsSources } from "@/kernel/config/resolver.ts";
import { projectSettingsPath, userSettingsPath } from "@/kernel/config/scope.ts";
import { SETTLE_MS } from "@/kernel/config/settings-watch.ts";
import { configRoot, credentialsPath } from "@/kernel/std/fs/paths.ts";
import { MCP_AREA } from "./mcp/declaration.ts";
import { TRUST_AREA } from "./trust/declaration.ts";

const MAX_FOLLOWED_DIRECTORIES = 16;

/** A file whose change is announced, how a name seen in its folder is recognised as it, and to whom. */
interface WatchedName {
  /** The file itself, or a folder whose entries with the `entries` extension all count. */
  path: string;
  entries?: ".json" | ".md";
  /** The areas whose lists are built from it, for the scope it belongs to. */
  areas: readonly string[];
}

/** What a settled change is about: the user's own things, or one followed directory. */
type ChangeScope = { directory?: string };

/** The files every list of the user's own things is built from. */
function userFiles(): WatchedName[] {
  const root = configRoot();
  const mcp = [MCP_AREA];
  return [
    { path: join(root, "mcp.json"), areas: mcp },
    { path: join(root, ".mcp.json"), areas: mcp },
    // The trust flags of every folder are kept here, so every trust list is built from it.
    { path: userSettingsPath(), areas: [MCP_AREA, TRUST_AREA] },
    { path: credentialsPath(), areas: mcp },
    { path: join(root, "plugins", "installed_plugins.json"), areas: mcp },
    ...policySettingsSources().flatMap(({ file, dropDir }): WatchedName[] => [
      { path: file, areas: mcp },
      { path: dropDir, entries: ".json", areas: mcp },
    ]),
  ];
}

/** The files a directory's lists add to the user's own. */
function directoryFiles(directory: string): WatchedName[] {
  const both = [MCP_AREA, TRUST_AREA];
  return [
    { path: join(directory, ".mcp.json"), areas: [MCP_AREA] },
    { path: projectSettingsPath(directory, "project"), areas: both },
    { path: projectSettingsPath(directory, "local"), areas: both },
    { path: join(directory, ".otherside", "agents"), entries: ".md", areas: [TRUST_AREA] },
  ];
}

/** The nearest folder that exists on the way to `path`, and the name in it that leads there. */
function nearestExisting(path: string): { folder: string; next: string } | null {
  let child = path;
  let folder = dirname(path);
  while (!existsSync(folder)) {
    const parent = dirname(folder);
    if (parent === folder) return null;
    child = folder;
    folder = parent;
  }
  return { folder, next: relative(folder, child).split(sep)[0] ?? basename(child) };
}

/** The watched path a name seen in its folder stands for; "" to watch again; null when not ours. */
type Matcher = (seen: string) => string | null;

function entryMatcher(name: WatchedName): Matcher {
  const { entries } = name;
  if (entries) return (seen) => (seen.endsWith(entries) ? join(name.path, seen) : null);
  const file = basename(name.path);
  return (seen) => (seen.startsWith(file) ? name.path : null);
}

/**
 * Watches the files a set of names lives in, by folder: a file is replaced by renaming a
 * temporary over it, which a watch on the file itself would miss. A folder that does not
 * exist yet is waited for from the nearest one that does.
 */
class NameWatch {
  private watchers: FSWatcher[] = [];
  private closed = false;

  constructor(
    private readonly names: readonly WatchedName[],
    private readonly changed: (path: string, name: WatchedName) => void,
  ) {
    this.arm();
  }

  private arm(): void {
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
    if (this.closed) return;
    const byFolder = new Map<string, Array<{ name: WatchedName; match: Matcher }>>();
    const claim = (folder: string, name: WatchedName, match: Matcher): void => {
      byFolder.set(folder, [...(byFolder.get(folder) ?? []), { name, match }]);
    };
    for (const name of this.names) {
      const target = name.entries ? join(name.path, "x") : name.path;
      const reach = nearestExisting(target);
      if (!reach) continue;
      if (reach.folder === dirname(target)) claim(reach.folder, name, entryMatcher(name));
      // A folder on the way appeared: watch again from there.
      else claim(reach.folder, name, (seen) => (seen === reach.next ? "" : null));
    }
    for (const [folder, rules] of byFolder) {
      try {
        this.watchers.push(
          watch(folder, (_event, seen) => {
            if (seen === null) return;
            for (const { name, match } of rules) {
              const path = match(seen.toString());
              if (path === "") this.arm();
              else if (path !== null) this.changed(path, name);
            }
          }),
        );
      } catch {
        // A folder that cannot be watched costs only the live notice; lists still read the files.
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
  }
}

/**
 * The extension family's own watch of the files its lists are built from: the user's own
 * things from the first list, and each directory a connection listed, at most sixteen, the
 * least recently listed dropped first. It is apart from the settings watch, which is one per
 * process, and never starts, stops or replaces it.
 */
export class ExtensionWatch {
  private user: NameWatch | null = null;
  private readonly directories = new Map<string, NameWatch>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;

  /** `changed`: the lists of `area` for `directory` (all of them when absent) may have changed. */
  constructor(private readonly changed: (area: string, directory: string | undefined) => void) {}

  /** A list was read: follow the user's own things, and the directory when there is one. */
  follow(directory: string | undefined): void {
    if (this.closed) return;
    this.user ??= new NameWatch(userFiles(), (path, name) => this.settle(path, name, {}));
    if (directory === undefined) return;
    const existing = this.directories.get(directory);
    this.directories.delete(directory);
    this.directories.set(
      directory,
      existing ??
        new NameWatch(directoryFiles(directory), (path, name) =>
          this.settle(path, name, { directory }),
        ),
    );
    for (const [oldest, watch] of this.directories) {
      if (this.directories.size <= MAX_FOLLOWED_DIRECTORIES) break;
      watch.close();
      this.directories.delete(oldest);
    }
  }

  /** One notice per file once it sits still: a save lands in several writes. */
  private settle(path: string, name: WatchedName, scope: ChangeScope): void {
    const key = JSON.stringify([path, scope.directory ?? null]);
    const pending = this.timers.get(key);
    if (pending !== undefined) clearTimeout(pending);
    const timer = setTimeout(() => {
      this.timers.delete(key);
      if (!this.closed) this.announce(name, scope);
    }, SETTLE_MS);
    timer.unref?.();
    this.timers.set(key, timer);
  }

  private announce(name: WatchedName, scope: ChangeScope): void {
    for (const area of name.areas) this.changed(area, scope.directory);
  }

  close(): void {
    this.closed = true;
    this.user?.close();
    for (const watch of this.directories.values()) watch.close();
    this.directories.clear();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

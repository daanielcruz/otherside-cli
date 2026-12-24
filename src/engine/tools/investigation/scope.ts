import { type Dirent, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const REPOSITORY_METADATA = ".git";
const MAX_WALKED_ENTRIES = 200_000;

export class ToolRefusal extends Error {}

export interface ScopeEntry {
  path: string;
  kind: "file" | "directory" | "link" | "other";
  // null when the link leaves the root.
  target?: string | null;
}

export class InvestigationScope {
  readonly root: string;

  constructor(directory: string) {
    this.root = realpathSync.native(directory);
  }

  resolve(path: string): string {
    let real: string;
    try {
      real = realpathSync.native(resolve(this.root, path));
    } catch {
      throw new ToolRefusal(`${path} does not exist.`);
    }
    if (!this.contains(real))
      throw new ToolRefusal(`${path} is outside the investigated directory.`);
    if (this.isRepositoryMetadata(real))
      throw new ToolRefusal(`${path} is repository metadata; use the history tool instead.`);
    return real;
  }

  resolveFile(path: string): string {
    const real = this.resolve(path);
    const stat = statSync(real);
    if (stat.isDirectory()) throw new ToolRefusal(`${path} is a directory; list it instead.`);
    if (!stat.isFile()) throw new ToolRefusal(`${path} is not a regular file.`);
    return real;
  }

  resolveDirectory(path: string): string {
    const real = this.resolve(path);
    if (!statSync(real).isDirectory()) throw new ToolRefusal(`${path} is not a directory.`);
    return real;
  }

  contains(real: string): boolean {
    const inner = relative(this.root, real);
    return inner === "" || (inner !== ".." && !inner.startsWith(`..${sep}`) && !isAbsolute(inner));
  }

  display(real: string): string {
    return relative(this.root, real).split(sep).join("/") || ".";
  }

  pathBelow(directory: string, entry: ScopeEntry): string {
    const prefix = this.display(directory);
    return prefix === "." ? entry.path : entry.path.slice(prefix.length + 1);
  }

  entries(directory: string): ScopeEntry[] {
    let listed: Dirent[];
    try {
      listed = readdirSync(directory, { withFileTypes: true });
    } catch {
      return [];
    }
    return listed
      .filter((entry) => entry.name.toLowerCase() !== REPOSITORY_METADATA)
      .map((entry) => this.entry(join(directory, entry.name), entry))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  // Yields to the event loop between directories so a cancellation reaches it.
  async *walk(directory: string, signal: AbortSignal): AsyncGenerator<ScopeEntry> {
    const pending = [directory];
    let visited = 0;
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      await new Promise((resume) => setImmediate(resume));
      signal.throwIfAborted();
      const entries = this.entries(next);
      visited += entries.length;
      if (visited > MAX_WALKED_ENTRIES)
        throw new ToolRefusal(
          `More than ${MAX_WALKED_ENTRIES} entries below ${this.display(directory)}; narrow the path.`,
        );
      yield* entries;
      for (const entry of entries.toReversed())
        if (entry.kind === "directory") pending.push(join(this.root, entry.path));
    }
  }

  private entry(path: string, dirent: Dirent): ScopeEntry {
    const shown = this.display(path);
    if (dirent.isDirectory()) return { path: shown, kind: "directory" };
    if (dirent.isFile()) return { path: shown, kind: "file" };
    if (!dirent.isSymbolicLink()) return { path: shown, kind: "other" };
    let target: string | null = null;
    try {
      const real = realpathSync.native(path);
      if (this.contains(real) && !this.isRepositoryMetadata(real)) target = this.display(real);
    } catch {}
    return { path: shown, kind: "link", target };
  }

  private isRepositoryMetadata(real: string): boolean {
    return relative(this.root, real)
      .split(sep)
      .some((segment) => segment.toLowerCase() === REPOSITORY_METADATA);
  }
}

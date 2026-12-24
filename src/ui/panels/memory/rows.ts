import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { homeShortened } from "@/kernel/std/fs/paths.ts";
import type { MemoryFile } from "@/kernel/std/types/memory.ts";

/** The name an instruction file is created under when the user or project has none yet. */
const NEW_INSTRUCTION_FILE = "OTHERSIDE.md";
/** Locations that read as the user's or the project's own file rather than one more path. */
const PRIMARY_NAMES: ReadonlySet<string> = new Set(["OTHERSIDE.md", "CLAUDE.md"]);

export type InstructionRowKind = "user" | "project" | "other";

export interface InstructionRow {
  kind: InstructionRowKind;
  path: string;
  label: string;
  description: string;
  exists: boolean;
}

interface RowContext {
  cwd: string;
  userRoot: string;
  /** Whether the project is a repository, so its file reads as checked in. */
  inRepository: boolean;
}

/** The path relative to the working directory when it sits inside it, else with `~` for home. */
function displayPathFrom(cwd: string, path: string): string {
  const inside = relative(cwd, path);
  return inside.length > 0 && !inside.startsWith("..") && !isAbsolute(inside)
    ? inside
    : homeShortened(path);
}

function isPrimaryIn(file: MemoryFile, dir: string): boolean {
  return (
    file.parent === undefined &&
    dirname(file.path) === dir &&
    PRIMARY_NAMES.has(basename(file.path))
  );
}

/**
 * One row per instruction file the session loaded, imports indented under the
 * file that names them, plus the user's and the project's own file when they
 * do not exist yet so choosing one creates it. Auto-memory has its own row.
 */
export function buildInstructionRows(
  files: readonly MemoryFile[],
  context: RowContext,
): InstructionRow[] {
  const { cwd, userRoot, inRepository } = context;
  const loaded = files.filter((file) => file.scope !== "automem");
  const user = loaded.find((file) => file.scope === "user" && isPrimaryIn(file, userRoot));
  const project = loaded.find((file) => file.scope === "project" && isPrimaryIn(file, cwd));
  const entries: { file: MemoryFile; exists: boolean }[] = loaded.map((file) => ({
    file,
    exists: true,
  }));
  if (user === undefined) {
    const path = join(userRoot, NEW_INSTRUCTION_FILE);
    entries.push({ file: { path, content: "", scope: "user" }, exists: false });
  }
  if (project === undefined) {
    const path = join(cwd, NEW_INSTRUCTION_FILE);
    entries.push({ file: { path, content: "", scope: "project" }, exists: false });
  }
  const userPath = user?.path ?? join(userRoot, NEW_INSTRUCTION_FILE);
  const projectPath = project?.path ?? join(cwd, NEW_INSTRUCTION_FILE);

  const depths = new Map<string, number>();
  return entries.map(({ file, exists }) => {
    const depth = file.parent === undefined ? 0 : (depths.get(file.parent) ?? 0) + 1;
    depths.set(file.path, depth);
    const kind: InstructionRowKind =
      file.scope === "user" && file.path === userPath
        ? "user"
        : file.scope === "project" && file.path === projectPath
          ? "project"
          : "other";
    const displayPath = displayPathFrom(cwd, file.path);
    const label =
      kind === "user"
        ? "User instructions"
        : kind === "project"
          ? "Project instructions"
          : depth > 0
            ? `${"  ".repeat(depth - 1)}L ${displayPath}`
            : displayPath;
    const description =
      file.scope === "user"
        ? `Saved in ${homeShortened(file.path)}`
        : kind === "project"
          ? `${inRepository ? "Checked in at" : "Saved in"} ./${basename(file.path)}`
          : file.parent !== undefined
            ? "@-imported"
            : "";
    return { kind, path: file.path, label, description, exists };
  });
}

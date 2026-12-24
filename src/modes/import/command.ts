import { resolve } from "node:path";
import { AGENT_STORE_LABEL } from "@/engine/import/source.ts";

export const IMPORT_ACTIONS = ["list", "preview", "apply", "undo", "move"] as const;
export type ImportAction = (typeof IMPORT_ACTIONS)[number];

export interface ImportCommand {
  readonly action: ImportAction;
  /** A project directory, a recorded directory, or a source folder name. */
  readonly project: string | null;
  /** For `move`, and for placing a project whose folder the source could not name. */
  readonly directory: string | null;
  readonly json: boolean;
}

export const IMPORT_HELP = [
  `Usage: otherside import <command> [options]`,
  "",
  `Bring sessions from ${AGENT_STORE_LABEL} on this machine into otherside, project by project.`,
  "Nothing is copied from credentials or the account; undo removes exactly what an import added.",
  "",
  "Commands:",
  "  list                           list the projects found, with what is already imported",
  "  preview <project>              show what an import would bring, convert and skip",
  "  apply <project>                import a project's sessions (a second run brings only what changed)",
  "  undo <project>                 remove what the project's import added",
  "  move <project> <directory>     place an imported project where it lives now",
  "",
  "<project> is a directory, or a folder name from `list` when the directory is unknown.",
  "",
  "Options:",
  "  --directory <path>             the directory for a project the source could not place",
  "  --json                         machine-readable output",
  "",
].join("\n");

function isImportAction(value: string | undefined): value is ImportAction {
  return value !== undefined && (IMPORT_ACTIONS as readonly string[]).includes(value);
}

/** Parses the words after `otherside import`; null asks for help. */
export function parseImportCommand(args: readonly string[]): ImportCommand | string | null {
  const positional: string[] = [];
  let directory: string | null = null;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") return null;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--directory") {
      const value = args[index + 1];
      if (value === undefined) return "--directory needs a path";
      directory = resolve(value);
      index += 1;
      continue;
    }
    if (arg !== undefined) positional.push(arg);
  }
  const [action, project, target] = positional;
  if (action === undefined) return null;
  if (!isImportAction(action)) return `Unknown import command: ${action}`;
  if (action !== "list" && project === undefined) return `import ${action} needs a project`;
  if (action === "move") {
    if (target === undefined) return "import move needs the directory the project lives in now";
    directory = resolve(target);
  }
  return {
    action,
    project: project === undefined ? null : resolveHandle(project),
    directory,
    json,
  };
}

function resolveHandle(project: string): string {
  return project.startsWith("/") || project.startsWith(".") || project.startsWith("~")
    ? resolve(project.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"))
    : project;
}

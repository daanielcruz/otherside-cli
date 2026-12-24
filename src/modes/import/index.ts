import {
  AGENT_STORE_LABEL,
  agentStoreLocation,
  applyImport,
  applyResultLines,
  discoverProjects,
  findRow,
  type ImportPreview,
  ImportRefusedError,
  type ImportRow,
  PREVIEW_FOOTER,
  PREVIEW_GROUP_TITLES,
  PREVIEW_GROUPS,
  previewImport,
  previewItems,
  relocateImport,
  relocateResultLine,
  rowExpiryWarning,
  rowLabel,
  rowStatusLabel,
  rowSummary,
  undoImport,
  undoResultLines,
} from "@/engine/import/index.ts";
import { homeShortened } from "@/kernel/std/fs/paths.ts";
import type { ImportCommand } from "./command.ts";

/** Runs one import command; returns the process exit code. */
export async function runImportCommand(command: ImportCommand): Promise<number> {
  const location = agentStoreLocation();
  const rows = await discoverProjects(location);
  if (command.action === "list") return printRows(rows, command.json);
  const row = command.project === null ? undefined : findRow(rows, command.project);
  if (row === undefined) {
    process.stderr.write(
      `No project found for ${command.project ?? ""}. Run \`otherside import list\`.\n`,
    );
    return 1;
  }
  try {
    return await runOnRow({ command, row, location });
  } catch (error) {
    if (!(error instanceof ImportRefusedError)) throw error;
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
}

interface RowCommandInput {
  command: ImportCommand;
  row: ImportRow;
  location: ReturnType<typeof agentStoreLocation>;
}

async function runOnRow(input: RowCommandInput): Promise<number> {
  const { command, row, location } = input;
  const directory = command.directory ?? undefined;
  switch (command.action) {
    case "preview": {
      const preview = await previewImport({ location, row, ...(directory ? { directory } : {}) });
      write(command.json ? json(previewJson(preview)) : previewText(preview));
      return 0;
    }
    case "apply": {
      const preview = await previewImport({ location, row, ...(directory ? { directory } : {}) });
      const result = await applyImport({
        location,
        row,
        digest: preview.digest,
        ...(directory ? { directory } : {}),
      });
      write(command.json ? json(result) : applyResultLines(result, homeShortened).join("\n"));
      return 0;
    }
    case "undo": {
      if (row.directory === null)
        throw new ImportRefusedError("Nothing imported for this project.");
      const result = await undoImport(row.directory);
      write(command.json ? json(result) : undoResultLines(result, homeShortened).join("\n"));
      return 0;
    }
    case "move": {
      if (row.directory === null || command.directory === null) {
        throw new ImportRefusedError("Import the project first, then move it.");
      }
      const result = await relocateImport(row.directory, command.directory);
      write(command.json ? json(result) : relocateResultLine(result, homeShortened));
      return 0;
    }
    case "list":
      return printRows([row], command.json);
  }
}

function printRows(rows: readonly ImportRow[], asJson: boolean): number {
  if (asJson) {
    write(json({ source: AGENT_STORE_LABEL, rows: rows.map(rowJson) }));
    return 0;
  }
  if (rows.length === 0) {
    write(`No ${AGENT_STORE_LABEL} projects found on this machine.`);
    return 0;
  }
  const lines = [`Projects found in ${AGENT_STORE_LABEL}`, ""];
  for (const row of rows) {
    lines.push(`${rowLabel(row, homeShortened)}  [${rowStatusLabel(row)}]`);
    const summary = rowSummary(row);
    if (summary.length > 0) lines.push(`  ${summary}`);
    const warning = rowExpiryWarning(row);
    if (warning !== null) lines.push(`  ${warning}`);
  }
  write(lines.join("\n"));
  return 0;
}

function rowJson(row: ImportRow): Record<string, unknown> {
  return {
    id: row.id,
    label: rowLabel(row, homeShortened),
    sourceFolder: row.sourceFolder,
    recordedDirectory: row.recordedDirectory,
    directory: row.directory,
    directoryState: row.directoryState,
    evidence: row.evidence,
    candidates: row.candidates,
    status: row.status,
    sessions: row.sessions.length,
    importedSessions: row.importedSessions,
    pendingSessions: row.pendingSessions,
    totalBytes: row.totalBytes,
    firstAt: row.firstAt === null ? null : new Date(row.firstAt).toISOString(),
    lastAt: row.lastAt === null ? null : new Date(row.lastAt).toISOString(),
    memoryNotes: row.memoryNotes,
    oldestExpiresInDays: row.oldestExpiresInDays,
  };
}

function previewJson(preview: ImportPreview): Record<string, unknown> {
  return {
    row: rowJson(preview.row),
    directory: preview.directory,
    readOnly: preview.readOnly,
    digest: preview.digest,
    items: previewItems(preview),
  };
}

/** The preview as the four groups a person reads, in order. */
export function previewText(preview: ImportPreview): string {
  const title = `Import ${rowLabel(preview.row, homeShortened)} from ${AGENT_STORE_LABEL}`;
  const items = previewItems(preview);
  const lines = [title];
  for (const group of PREVIEW_GROUPS) {
    const grouped = items.filter((item) => item.group === group);
    if (grouped.length === 0) continue;
    lines.push("", PREVIEW_GROUP_TITLES[group]);
    for (const item of grouped) {
      lines.push(`  ${item.title}`);
      if (item.detail.length > 0) lines.push(`    ${item.detail}`);
    }
  }
  lines.push("", PREVIEW_FOOTER);
  return lines.join("\n");
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function write(text: string): void {
  process.stdout.write(`${text}\n`);
}

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SubagentResult } from "./types.ts";

const REPORT_PATH_IN_BODY_RE = /`((?:\/|[A-Za-z]:[\\/])[^`\n]*[\\/]reports[\\/][^`\n]+\.md)`/;

export function reportPathFromBody(body: string): string | null {
  const match = body.match(REPORT_PATH_IN_BODY_RE);
  return match ? (match[1] ?? null) : null;
}

export function withGuaranteedReport(body: string, output: string): string {
  const reportPath = reportPathFromBody(body);
  if (!reportPath) return output;
  if (!existsSync(reportPath)) {
    try {
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, output, "utf8");
    } catch {
      return output;
    }
  }
  return output.includes(reportPath) ? output : `${output}\n\nReport: ${reportPath}`;
}

/** An agent's answer as its caller reads it: with its setup warnings and the worktree it ran in. */
export function formatAgentResultContent(result: SubagentResult): string {
  let content = result.output;
  for (const warning of result.setupWarnings ?? []) {
    if (content.length > 0 && !content.endsWith("\n")) {
      content += "\n";
    }
    content += `Warning: ${warning}\n`;
  }
  if (result.worktreePath) {
    const statusSuffix = result.worktreeDeleted ? " removed (unchanged)" : "";
    const trailer = `worktree: ${result.worktreePath} (branch ${result.worktreeBranch})${statusSuffix}`;
    if (result.worktreeWarning) {
      if (content.length > 0 && !content.endsWith("\n")) {
        content += "\n";
      }
      content += `Warning: ${result.worktreeWarning}\n`;
    }
    if (content.length > 0 && !content.endsWith("\n")) {
      content += "\n";
    }
    content += trailer;
  }
  return content;
}

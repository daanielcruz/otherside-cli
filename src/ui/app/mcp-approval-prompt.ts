import { relative } from "node:path";
import { projectSettingsPath } from "@/kernel/config/scope.ts";
import { approveProjectMcpServer, rejectProjectMcpServer } from "@/kernel/mcp/config.ts";
import { refreshMcpTools } from "@/kernel/mcp/index.ts";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import type { McpApprovalChoice } from "@/ui/panels/mcp-approval/string-view.ts";

/** The notice a choice that could not be saved leaves in the transcript. */
export function unsavedMcpChoicesNotice(cwd: string): string {
  const file =
    relative(cwd, projectSettingsPath(cwd, "local")) || projectSettingsPath(cwd, "local");
  return `One or more of your MCP server choices could not be saved (check permissions on ${file}) · you will be asked again next startup`;
}

/**
 * Shows the question for `servers` and resolves with the person's answer, or with
 * null when the question closes without one.
 */
export function askMcpApproval(servers: readonly string[]): Promise<McpApprovalChoice | null> {
  return new Promise((resolve) => {
    let choice: McpApprovalChoice | null = null;
    overlayStack.open("mcpApproval", {
      servers,
      onDone: (answer: McpApprovalChoice) => {
        choice = answer;
      },
    });
    const entry = overlayStore.getState().openStack.at(-1);
    const unsubscribe = overlayStore.subscribe(() => {
      if (entry !== undefined && overlayStore.getState().openStack.includes(entry)) return;
      unsubscribe();
      resolve(choice);
    });
  });
}

/**
 * Keeps the answer in this folder's local settings, the store the `/mcp` panel and
 * the extension actions read and write, then connects what was approved in this
 * session. Returns the notice to show when the answer could not be saved.
 */
export async function keepMcpApproval(
  cwd: string,
  choice: McpApprovalChoice,
): Promise<string | null> {
  let saved = true;
  for (const [index, name] of choice.approved.entries()) {
    const approveFuture = choice.approveFuture && index === 0;
    saved =
      (await approveProjectMcpServer(cwd, name, approveFuture).then(
        () => true,
        () => false,
      )) && saved;
  }
  for (const name of choice.rejected) {
    saved =
      (await rejectProjectMcpServer(cwd, name).then(
        () => true,
        () => false,
      )) && saved;
  }
  if (choice.approved.length > 0) void refreshMcpTools(cwd).catch(() => {});
  return saved ? null : unsavedMcpChoicesNotice(cwd);
}

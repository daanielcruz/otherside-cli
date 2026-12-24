import { z } from "zod";
import type { LoopTool } from "@/engine/transport/tool-loop.ts";
import { confineReadOnly } from "./confinement.ts";
import { GitRepository } from "./git.ts";
import { history } from "./history.ts";
import { listFiles } from "./list-files.ts";
import { readFile } from "./read-file.ts";
import { InvestigationScope, ToolRefusal } from "./scope.ts";
import { searchContents } from "./search-contents.ts";
import type { InvestigationTool } from "./types.ts";

export const READ_ONLY_NOTICE =
  "This run is read-only. Your tools read the files of one directory and inspect its Git history; none of them can change anything or run a program.";

export function investigationTools(
  directory: string,
  confine: (argv: string[]) => string[] = confineReadOnly,
): LoopTool[] {
  const scope = new InvestigationScope(directory);
  const git = new GitRepository(scope, confine);
  const bind = <Input>(tool: InvestigationTool<Input>): LoopTool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: z.toJSONSchema(tool.input),
    async run(input, signal) {
      const parsed = tool.input.safeParse(input);
      if (!parsed.success)
        return {
          content: `Invalid ${tool.name} input: ${z.prettifyError(parsed.error)}`,
          isError: true,
        };
      try {
        return { content: await tool.run(parsed.data, { scope, git, signal }), isError: false };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ToolRefusal) return { content: error.message, isError: true };
        return {
          content: `${tool.name} failed: ${error instanceof Error ? error.message : "unknown error"}`,
          isError: true,
        };
      }
    },
  });
  return [bind(readFile), bind(listFiles), bind(searchContents), bind(history)];
}

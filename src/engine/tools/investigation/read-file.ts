import { statSync } from "node:fs";
import { z } from "zod";
import {
  fileTooLargeMessage,
  MAX_FILE_SIZE,
  MAX_OUTPUT_TOKENS,
} from "@/engine/tools/builtins/read/limits.ts";
import { formatNumberedLines, numberLinesFromStream } from "@/engine/tools/builtins/read/read.ts";
import { investigatedRange, lineRange, numberedText } from "./numbered-text.ts";
import { ToolRefusal } from "./scope.ts";
import type { InvestigationTool } from "./types.ts";

const input = z.object({
  path: z.string().min(1).describe("File path, relative to the investigated directory."),
  ...lineRange,
});

export const readFile: InvestigationTool<z.infer<typeof input>> = {
  name: "ReadFile",
  description:
    "Reads a text file inside the investigated directory and returns its lines numbered from 1. Use offset and limit for a line range; files over 256 KB need a range. Paths are relative to the directory; nothing outside it and nothing under .git can be read.",
  input,
  async run(args, { scope }) {
    const path = scope.resolveFile(args.path);
    const range = investigatedRange(args);
    const size = statSync(path).size;
    const ranged = args.offset !== undefined || args.limit !== undefined;
    if (size > MAX_FILE_SIZE && !ranged)
      throw new ToolRefusal(fileTooLargeMessage(size, MAX_FILE_SIZE, ""));
    const lines =
      size > MAX_FILE_SIZE
        ? await numberLinesFromStream(path, range, MAX_OUTPUT_TOKENS)
        : formatNumberedLines(await Bun.file(path).text(), range);
    return numberedText(args.path, range, lines);
  },
};

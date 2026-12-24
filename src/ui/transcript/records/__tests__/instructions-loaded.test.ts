import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import chalk from "chalk";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { Glyph } from "@/ui/theme/theme.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";

const BOLD = "\u001b[1m";
const originalColorLevel = chalk.level;

beforeEach(() => {
  chalk.level = 3;
});

afterEach(() => {
  chalk.level = originalColorLevel;
});

describe("an instruction file a Read pulled in", () => {
  it("replays from its record after resume", () => {
    const records = [
      {
        type: "attachment" as const,
        ts: "2026-01-01T00:00:00.000Z",
        attachment: {
          type: "instructions_loaded",
          path: "/workspace/app/AGENTS.md",
          displayPath: "app/AGENTS.md",
        },
      },
    ];
    expect(sessionRecordsToTranscript(records)).toEqual([
      { id: "rec_0", kind: "instructions_loaded", text: "app/AGENTS.md" },
    ]);
  });

  it("is drawn as one Loaded line with the path in bold", () => {
    const view = new StringViewTranscript();
    view.setEntries([{ kind: "instructions_loaded", displayPath: "app/AGENTS.md" }]);
    const row = view.render(120).find((line) => stripAnsi(line).includes("app/AGENTS.md"));
    expect(stripAnsi(row ?? "")).toBe(`${Glyph.lozenge} Loaded app/AGENTS.md`);
    const pathStart = row?.indexOf("app/AGENTS.md") ?? -1;
    expect(row?.slice(0, pathStart)).toContain(BOLD);
    expect(row?.slice(0, row.indexOf("Loaded"))).not.toContain(BOLD);
  });
});

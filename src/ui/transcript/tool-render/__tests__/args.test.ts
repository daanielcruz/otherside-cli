import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { pathToFileURL } from "node:url";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { segmentsToAnsi, summarizeArgSegments } from "@/ui/transcript/tool-render/args.ts";

const originalForceHyperlink = process.env.FORCE_HYPERLINK;
const originalTrackedCwd = getTrackedCwd();

beforeAll(() => {
  process.env.FORCE_HYPERLINK = "1";
});

afterAll(() => {
  if (originalForceHyperlink === undefined) delete process.env.FORCE_HYPERLINK;
  else process.env.FORCE_HYPERLINK = originalForceHyperlink;
});

describe("file path arguments", () => {
  beforeEach(() => setTrackedCwd("/workspace/project"));
  afterEach(() => setTrackedCwd(originalTrackedCwd));

  for (const filePath of ["data/report.csv", "./out.csv", "exports/relatório final.csv"]) {
    it(`links ${filePath} to its file in the session directory`, () => {
      const title = segmentsToAnsi(summarizeArgSegments("Read", { file_path: filePath }));
      const target = pathToFileURL(`/workspace/project/${filePath.replace(/^\.\//, "")}`).href;
      expect(title).toBe(`\x1b]8;;${target}\x1b\\${filePath}\x1b]8;;\x1b\\`);
    });
  }
});

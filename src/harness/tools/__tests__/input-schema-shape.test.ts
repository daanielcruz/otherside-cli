import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

test("no tool composes its input schema at the top level", () => {
  const composed = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "__tests__")
    .filter(({ name }) => {
      const { inputSchema } = JSON.parse(readFileSync(join(root, name, "tool.json"), "utf8"));
      return ["oneOf", "anyOf", "allOf"].some((keyword) => keyword in inputSchema);
    })
    .map(({ name }) => name);
  expect(composed).toEqual([]);
});

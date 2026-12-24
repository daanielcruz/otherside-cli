import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { allSchemas } from "@/engine/tools/index.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import * as tools from "@/engine/tools/registry.ts";

const srcRoot = join(import.meta.dir, "..");

/**
 * A reset spends something of the person's, so only a client's confirmed request may reach
 * it. Each entry here is a place a person confirms; a tool, a model-run command, a delegated
 * agent, a retry or a timer never belongs on this list.
 */
const RESET_CALLERS = ["modes/acp/usage.ts", "ui/panels/quota/reset-confirm.ts"];
const RESET_OWNER = "engine/session/usage/resets.ts";

function productionFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === "__tests__" ? [] : productionFiles(path);
    return /\.tsx?$/.test(entry) && !entry.endsWith(".d.ts") ? [path] : [];
  });
}

function filesWhere(matches: (line: string) => boolean): string[] {
  return productionFiles(srcRoot)
    .filter((file) => readFileSync(file, "utf8").split("\n").some(matches))
    .map((file) => relative(srcRoot, file).split("\\").join("/"))
    .sort();
}

describe("what can spend a usage reset", () => {
  it("is named only by the store and the places a person confirms", () => {
    expect(filesWhere((line) => /\bperformReset\b/.test(line))).toEqual(
      [RESET_OWNER, ...RESET_CALLERS].sort(),
    );
  });

  it("reaches a provider's reset capability only through the store", () => {
    const declaration = /^\s*(readonly\s+)?usageResets\??:/;
    const reference = /(?<![\w/])usageResets\b/;
    expect(filesWhere((line) => reference.test(line) && !declaration.test(line))).toEqual([
      RESET_OWNER,
    ]);
  });

  it("offers the model no tool for it", () => {
    registerAllBuiltins();
    const names = [
      ...tools.list().map((handler) => handler.schema.name),
      ...allSchemas.map((schema) => schema.name),
    ];
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => /reset/i.test(name))).toEqual([]);
  });
});

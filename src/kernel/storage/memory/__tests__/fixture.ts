import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { canonicalize } from "@/kernel/storage/memory/walker.ts";

const ENV_KEYS = ["OTHERSIDE_CONFIG_DIR", "OTHERSIDE_POLICY_DIR", "OTHERSIDE_DISABLE_AUTO_MEMORY"];

export interface MemoryFixture {
  root: string;
  project: string;
  configDir: string;
  policyDir: string;
  write(relativePath: string, content: string): string;
  cleanup(): void;
}

/** A disposable project, user config root and managed policy root under one temp dir. */
export function createMemoryFixture(): MemoryFixture {
  const root = canonicalize(mkdtempSync(join(tmpdir(), "otherside-memory-")));
  const project = join(root, "workspace");
  const configDir = join(root, "config");
  const policyDir = join(root, "policy");
  for (const dir of [project, configDir, policyDir]) mkdirSync(dir, { recursive: true });
  const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  process.env.OTHERSIDE_POLICY_DIR = policyDir;
  process.env.OTHERSIDE_DISABLE_AUTO_MEMORY = "1";
  return {
    root,
    project,
    configDir,
    policyDir,
    write(relativePath, content) {
      const path = join(root, relativePath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      return path;
    },
    cleanup() {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      removeScratch(root);
    },
  };
}

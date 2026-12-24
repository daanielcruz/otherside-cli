import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import type { MemoryFile } from "@/kernel/std/types/memory.ts";
import { buildInstructionRows } from "@/ui/panels/memory/rows.ts";

const CWD = "/workspace/project";
const USER_ROOT = "/home/placeholder/.otherside";

function rows(files: MemoryFile[], inRepository = true) {
  return buildInstructionRows(files, { cwd: CWD, userRoot: USER_ROOT, inRepository }).map(
    ({ kind, label, description, exists }) => ({ kind, label, description, exists }),
  );
}

describe("/memory rows", () => {
  it("names the user's and the project's own files and indents imports under them", () => {
    expect(
      rows([
        { path: `${USER_ROOT}/OTHERSIDE.md`, content: "u", scope: "user" },
        { path: `${CWD}/CLAUDE.md`, content: "p", scope: "project" },
        { path: `${CWD}/notes.md`, content: "n", scope: "project", parent: `${CWD}/CLAUDE.md` },
        { path: `${CWD}/OTHERSIDE.local.md`, content: "l", scope: "local" },
        { path: `${CWD}/MEMORY.md`, content: "m", scope: "automem" },
      ]),
    ).toEqual([
      {
        kind: "user",
        label: "User instructions",
        description: `Saved in ${USER_ROOT}/OTHERSIDE.md`,
        exists: true,
      },
      {
        kind: "project",
        label: "Project instructions",
        description: "Checked in at ./CLAUDE.md",
        exists: true,
      },
      { kind: "other", label: "L notes.md", description: "@-imported", exists: true },
      { kind: "other", label: "OTHERSIDE.local.md", description: "", exists: true },
    ]);
  });

  it("offers OTHERSIDE.md for a user or project that has no file of its own yet", () => {
    expect(rows([{ path: `${CWD}/AGENTS.md`, content: "a", scope: "project" }], false)).toEqual([
      { kind: "other", label: "AGENTS.md", description: "", exists: true },
      {
        kind: "user",
        label: "User instructions",
        description: `Saved in ${join(USER_ROOT, "OTHERSIDE.md")}`,
        exists: false,
      },
      {
        kind: "project",
        label: "Project instructions",
        description: "Saved in ./OTHERSIDE.md",
        exists: false,
      },
    ]);
  });
});

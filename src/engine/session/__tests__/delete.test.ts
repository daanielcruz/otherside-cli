import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { deleteSession } from "@/engine/session/delete.ts";
import { claimSession, releaseSession } from "@/engine/session/registry.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const TARGET = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
/** Shares the target's leading characters, so a prefix match would take it too. */
const NEIGHBOUR = "00000000-0000-4000-8000-0000000000012";
const repo = resolve(import.meta.dir, "../../../..");
const request = { client: "terminal", clientName: null } as const;

let root: string;
let config: string;
let ephemeral: string;
const saved = {
  config: process.env.OTHERSIDE_CONFIG_DIR,
  ephemeral: process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR,
};
const holders: ReturnType<typeof Bun.spawn>[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "session-delete-"));
  config = join(root, "config");
  ephemeral = join(root, "ephemeral");
  process.env.OTHERSIDE_CONFIG_DIR = config;
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = ephemeral;
  for (const id of [TARGET, OTHER, NEIGHBOUR]) storeSession(id);
  write(join(config, "projects/-workspace/memory/MEMORY.md"));
  write(join(config, "projects/-workspace/other-notes.txt"));
});

afterEach(async () => {
  for (const holder of holders.splice(0)) {
    holder.kill();
    await holder.exited;
  }
  releaseSession(TARGET);
  restore("OTHERSIDE_CONFIG_DIR", saved.config);
  restore("OTHERSIDE_EPHEMERAL_SESSIONS_DIR", saved.ephemeral);
  removeScratch(root);
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function write(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "fixture\n");
}

/** Everything a session keeps, in two project folders and the ephemeral store. */
function storeSession(id: string): void {
  for (const folder of [join(config, "projects/-workspace"), join(config, "projects/-moved")]) {
    write(join(folder, `${id}.jsonl`));
    write(join(folder, id, "subagents", "agent-fixture.jsonl"));
    write(join(folder, id, "tool-results", "result.txt"));
    write(join(folder, id, "system-injections.jsonl"));
  }
  write(join(ephemeral, "-scratch", `${id}.jsonl`));
  for (const dir of ["file-history", "tasks", "debug", "image-cache"])
    write(join(config, dir, id, "entry"));
}

function files(): string[] {
  return (readdirSync(root, { recursive: true, encoding: "utf8" }) as string[])
    .filter((path) => !existsSync(join(root, path)) || !isDirectory(join(root, path)))
    .map((path) => relative(root, join(root, path)).replaceAll("\\", "/"))
    .sort();
}

function isDirectory(path: string): boolean {
  return readdirSafe(path) !== null;
}

function readdirSafe(path: string): string[] | null {
  try {
    return readdirSync(path);
  } catch {
    return null;
  }
}

async function holdElsewhere(id: string): Promise<void> {
  const holder = Bun.spawn(
    [process.execPath, join(import.meta.dir, "session-holder-fixture.ts"), id],
    { cwd: repo, stdin: "pipe", stdout: "pipe", stderr: "inherit", env: process.env },
  );
  holders.push(holder);
  const reader = holder.stdout.getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  if (new TextDecoder().decode(value).trim() !== "claimed") throw new Error("Holder refused");
}

describe("session delete", () => {
  test("removes every file kept under the session's id and nothing else", async () => {
    const before = files();

    const deletion = await deleteSession({ sessionId: TARGET, ...request });

    expect(deletion.deleted).toBe(true);
    const after = files();
    expect(after.filter((path) => path.includes(TARGET) && !path.includes(NEIGHBOUR))).toEqual([]);
    expect(after).toEqual(
      before.filter((path) => !path.includes(TARGET) || path.includes(NEIGHBOUR)),
    );
    expect(after).toContain("config/projects/-workspace/memory/MEMORY.md");
    expect(after).toContain(`config/projects/-workspace/${OTHER}.jsonl`);
    expect(existsSync(join(config, "session-registry", `${TARGET}.json`))).toBe(false);
  });

  test("refuses a session another running process holds and removes nothing", async () => {
    await holdElsewhere(TARGET);
    const before = files();

    const deletion = await deleteSession({ sessionId: TARGET, ...request });

    expect(deletion).toMatchObject({ deleted: false, holder: { clientName: "holder" } });
    expect(files().filter((path) => !path.startsWith("config/session-registry"))).toEqual(
      before.filter((path) => !path.startsWith("config/session-registry")),
    );
  });

  test("refuses the session this process holds", async () => {
    claimSession({ sessionId: TARGET, cwd: root, ...request });

    const deletion = await deleteSession({ sessionId: TARGET, ...request });

    expect(deletion).toMatchObject({ deleted: false, holder: { pid: process.pid } });
    expect(existsSync(join(config, "projects/-workspace", `${TARGET}.jsonl`))).toBe(true);
  });

  test("deletes a session whose holder ended without letting it go", async () => {
    await holdElsewhere(TARGET);
    const holder = holders.pop();
    holder?.kill("SIGKILL");
    await holder?.exited;

    expect((await deleteSession({ sessionId: TARGET, ...request })).deleted).toBe(true);
    expect(existsSync(join(config, "projects/-workspace", `${TARGET}.jsonl`))).toBe(false);
  });

  test.each(["..", "../config", "a/b", ""])("refuses %j as a session id", async (id) => {
    const before = files();
    await expect(deleteSession({ sessionId: id, ...request })).rejects.toThrow("Not a session id");
    expect(files()).toEqual(before);
  });
});

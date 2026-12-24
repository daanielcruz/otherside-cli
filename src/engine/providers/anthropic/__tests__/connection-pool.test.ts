import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { signInConnectionInit } from "@/engine/providers/_shared/connection.ts";
import { STANDARD_SIGN_IN } from "@/engine/providers/anthropic/request-sign-in.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const repo = resolve(import.meta.dir, "../../../../..");

async function runFixture(mode: "pool" | "hello"): Promise<Record<string, unknown>> {
  const home = mkdtempSync(join(tmpdir(), "connection-pool-home-"));
  try {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "connection-pool-fixture.ts"), mode],
      {
        cwd: repo,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          HOME: home,
          OTHERSIDE_CONFIG_DIR: join(home, ".otherside"),
          OTHERSIDE_REMOTE_HOME: join(home, ".otherside"),
          NODE_ENV: "test",
        },
      },
    );
    const [output, errors, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) throw new Error(errors);
    return JSON.parse(output.trim().split("\n").at(-1) ?? "{}");
  } finally {
    removeScratch(home);
  }
}

describe("kept connections of Anthropic sign-ins", () => {
  it("leaves the standard sign-in's request options exactly as they were", () => {
    expect(signInConnectionInit("anthropic", STANDARD_SIGN_IN)).toEqual({});
  });

  it("never carries two sign-ins on one connection and reuses one within a sign-in", async () => {
    const { carried, connections } = await runFixture("pool");
    expect(carried).toEqual({ standard: [1, 1, 1], one: [2, 2], two: [3] });
    expect(connections).toBe(3);
  });

  it("opens an extra sign-in's connection with the same handshake as the standard one's", async () => {
    const { hellos } = await runFixture("hello");
    expect(Array.isArray(hellos) && hellos.length).toBe(2);
    if (!Array.isArray(hellos)) return;
    expect(hellos[1]).toBe(hellos[0]);
  });
});

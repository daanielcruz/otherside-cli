import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ExtNotice } from "@/engine/extensions/index.ts";
import { setPathTrusted } from "@/kernel/config/project-trust.ts";
import {
  closeTestConnections,
  ExtensionScratch,
  testConnection,
  writeJson,
} from "./extension-fixture.ts";

let scratch: ExtensionScratch;

beforeEach(() => {
  scratch = new ExtensionScratch();
});

afterEach(async () => {
  await closeTestConnections();
  scratch.restore();
});

const NOTICE: ExtNotice = {
  tone: "blocked",
  text: "This folder is not trusted: its hooks, allow rules and approvals are not applied.",
  action: { id: "review_trust", label: "Review and trust", effect: "none" },
};

function carryOneHook(): void {
  writeJson(join(scratch.project, ".otherside", "settings.json"), {
    hooks: { stop: [{ type: "command", command: "echo stopped" }] },
  });
}

describe("an untrusted folder on the other areas' lists", () => {
  test("the MCP list says the folder is not trusted while it holds something back", async () => {
    carryOneHook();
    const { connection } = testConnection();

    const untrusted = await connection.list({ area: "mcp", directory: scratch.project });
    expect(untrusted.notices[0]).toEqual(NOTICE);

    await setPathTrusted(scratch.project);
    const trusted = await connection.list({ area: "mcp", directory: scratch.project });
    expect(trusted.notices).not.toContainEqual(NOTICE);
  });

  test("a folder that holds nothing back has no notice", async () => {
    const { connection } = testConnection();
    const list = await connection.list({ area: "mcp", directory: scratch.project });
    expect(list.notices).not.toContainEqual(NOTICE);
  });

  test("the user's own list has no notice", async () => {
    carryOneHook();
    const { connection } = testConnection();
    const list = await connection.list({ area: "mcp" });
    expect(list.notices).not.toContainEqual(NOTICE);
  });

  test("the notice's action moves to the trust area", async () => {
    carryOneHook();
    const { connection } = testConnection();
    const outcome = await connection.action({
      area: "mcp",
      action: "review_trust",
      directory: scratch.project,
    });
    expect(outcome.reply).toEqual({ outcome: "done", show: { area: "trust" }, reload: false });
  });
});

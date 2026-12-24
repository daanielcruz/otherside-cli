import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetSandboxState } from "@/engine/sandbox/manager.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { Bash } from "../bash.ts";

const SANDBOX_FLAG = "OTHERSIDE_SANDBOX_BASH";

describe.skipIf(process.platform !== "darwin")("a sandboxed Bash session", () => {
  let project: string;
  let previousCwd: string;
  let previousFlag: string | undefined;

  beforeEach(() => {
    project = realpathSync(mkdtempSync(join(tmpdir(), "otherside-sandbox-cwd-")));
    mkdirSync(join(project, "sub"));
    previousCwd = getTrackedCwd();
    previousFlag = process.env[SANDBOX_FLAG];
    process.env[SANDBOX_FLAG] = "1";
    resetSandboxState();
    setTrackedCwd(project);
  });

  afterEach(() => {
    setTrackedCwd(previousCwd);
    if (previousFlag === undefined) delete process.env[SANDBOX_FLAG];
    else process.env[SANDBOX_FLAG] = previousFlag;
    resetSandboxState();
    removeScratch(project);
  });

  function run(command: string): Promise<ToolResult> {
    const ctx: RequestContext = {
      provider: "anthropic",
      model: "test-model",
      effort: null,
      permissionMode: "yolo",
      sessionId: `sandbox-cwd-${crypto.randomUUID()}`,
      cwd: project,
    };
    return Bash.run({ id: `bash-${crypto.randomUUID()}`, name: "Bash", input: { command } }, ctx);
  }

  test("keeps the folder a command moved into for the next command", async () => {
    const moved = await run("cd sub && pwd -P");
    const next = await run("pwd -P");
    expect(String(moved.content)).not.toContain("operation not permitted");
    expect(String(next.content).trim()).toBe(join(project, "sub"));
    expect(getTrackedCwd()).toBe(join(project, "sub"));
  });
});

import { afterEach, describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { clear as clearBackgroundTasks, list } from "@/engine/background/tasks/background.ts";
import * as backgroundControllers from "@/engine/background/tasks/background-controllers.ts";
import { runTypedCommand } from "@/engine/queue/turn/typed-command.ts";
import { killBackground } from "@/engine/tools/builtins/background.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { resetShellSnapshotForTests } from "@/kernel/storage/shell-snapshot.ts";

const CALL_ID = "typed-command-fixture";

const ctx: RequestContext = {
  provider: "anthropic",
  model: "claude-sonnet-5",
  effort: null,
  permissionMode: "default",
  sessionId: "typed-command",
  cwd: tmpdir(),
};

afterEach(() => {
  for (const task of list()) if (task.kind === "shell") killBackground(task.id);
  clearBackgroundTasks();
  resetShellSnapshotForTests();
});

async function controllerOnceRunning() {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const controller = backgroundControllers.get(CALL_ID);
    if (controller) return controller;
    await Bun.sleep(5);
  }
  throw new Error("the command never became movable");
}

describe("runTypedCommand", () => {
  it("returns what the command printed and its exit code", async () => {
    const typed = await runTypedCommand("printf out; exit 3", ctx, {
      callId: CALL_ID,
      onProgress: () => {},
      onInterrupt: () => {},
    });
    expect(typed.outcome).toBe("finished");
    expect(typed.run.stdout).toBe("out");
    expect(typed.run.exitCode).toBe(3);
    expect(typed.resultMeta).toMatchObject({ kind: "bash", exit_code: 3 });
    expect(backgroundControllers.get(CALL_ID)).toBeUndefined();
  });

  it("is moved to a background shell task when its background key is pressed", async () => {
    const pending = runTypedCommand("sleep 30", ctx, {
      callId: CALL_ID,
      onProgress: () => {},
      onInterrupt: () => {},
    });
    (await controllerOnceRunning()).signal();
    const typed = await pending;
    const [task] = list();
    expect(typed.outcome).toBe("backgrounded");
    expect(task).toMatchObject({ kind: "shell", status: "running" });
    expect(typed.run.stdout).toStartWith(
      `Command was manually backgrounded by user with ID: ${task?.id}.`,
    );
    expect(typed.resultMeta).toMatchObject({ kind: "bash", status: "background" });
  });

  it("tells the caller at once when the user stops it", async () => {
    let interrupted = 0;
    const pending = runTypedCommand("sleep 30", ctx, {
      callId: CALL_ID,
      onProgress: () => {},
      onInterrupt: () => {
        interrupted += 1;
      },
    });
    const controller = await controllerOnceRunning();
    controller.abort?.();
    controller.abort?.();
    expect(interrupted).toBe(1);
    const typed = await pending;
    expect(typed.outcome).toBe("interrupted");
    expect(typed.run.stderr).toContain("Interrupted by user");
    expect(list()).toHaveLength(0);
  });
});

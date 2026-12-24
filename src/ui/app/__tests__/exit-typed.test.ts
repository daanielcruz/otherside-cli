import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Buffer } from "node:buffer";
import * as fs from "node:fs";
import type { SlashResult } from "@/commands/types.ts";
import { clear as clearBackgroundTasks } from "@/engine/background/tasks/background.ts";
import { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { killBackground, listBackground } from "@/engine/tools/builtins/background.ts";
import { Bash } from "@/engine/tools/builtins/bash.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import {
  openStringView,
  type StringViewController,
} from "@/terminal-runtime/string-view/host/string-view-host.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { createHandleSlash } from "@/ui/app/dispatch/slash.ts";
import type { StringViewDispatch } from "@/ui/app/dispatch/string-view-dispatch.ts";
import type { DispatchLoopDeps } from "@/ui/app/dispatch/types.ts";
import { buildStringViewRoot } from "@/ui/app/string-view-root.ts";
import { confirmExit } from "@/ui/panels/exit/string-view.ts";

const WIDTH = 80;
const CTRL_C = "\x03";
const ESCAPE = "\x1b";
// A lone ESC waits out the decoder's ambiguity window before it reads as a key.
const ESCAPE_FLUSH_MS = 120;
const WAIT_LIMIT_MS = 2_000;

class FakeOutput {
  columns = WIDTH;
  rows = 40;

  write(): boolean {
    return true;
  }

  on(): this {
    return this;
  }

  off(): this {
    return this;
  }
}

class FakeInput {
  isTTY = true;
  isRaw = false;
  private readonly dataHandlers = new Set<(chunk: Buffer) => void>();

  setRawMode(raw: boolean): this {
    this.isRaw = raw;
    return this;
  }

  resume(): this {
    return this;
  }

  pause(): this {
    return this;
  }

  on(event: string, handler: (chunk: Buffer) => void): this {
    if (event === "data") this.dataHandlers.add(handler);
    return this;
  }

  off(event: string, handler: (chunk: Buffer) => void): this {
    if (event === "data") this.dataHandlers.delete(handler);
    return this;
  }

  send(bytes: string): void {
    for (const handler of [...this.dataHandlers]) handler(Buffer.from(bytes, "binary"));
  }
}

const openControllers: StringViewController[] = [];

afterEach(async () => {
  for (const controller of openControllers) {
    controller.close();
    await controller.finished();
  }
  openControllers.length = 0;
  for (const shell of listBackground()) {
    const killed = killBackground(shell.id);
    if ("stopped" in killed) await killed.stopped;
  }
  while (overlayStore.getState().openStack.length > 0) overlayStack.closeTop();
  clearBackgroundTasks();
  (fs.writeSync as unknown as { mockRestore?: () => void }).mockRestore?.();
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  while (!condition() && Date.now() < deadline) await delay(5);
}

/** A main-agent Bash call with run_in_background, the way the model starts one. */
async function startShellLikeTheModel(): Promise<void> {
  const ctx: RequestContext = {
    provider: "anthropic",
    model: "<model>",
    effort: null,
    permissionMode: "yolo",
    sessionId: "exit-typed",
    cwd: process.cwd(),
    originalCwd: process.cwd(),
  };
  const result = await Bash.run(
    {
      id: "call-sleep",
      name: "Bash",
      input: {
        command: "sleep 400",
        description: "Sleep for 400 seconds",
        run_in_background: true,
        dangerouslyDisableSandbox: true,
      },
    },
    ctx,
  );
  expect(result.is_error).not.toBe(true);
}

/** The app's frame and keyboard: typed lines reach the slash handler, exit keys ask first. */
function openApp() {
  spyOn(fs, "writeSync").mockImplementation(((_fd: number, data: string) =>
    Buffer.byteLength(data)) as typeof fs.writeSync);
  let exits = 0;
  const deps = {
    session: { id: "exit-typed", cwd: process.cwd(), eventSeq: 0, messages: [], worktree: null },
    broker: { read: () => ({ provider: "anthropic", model: "claude-sonnet-5" }) },
    agent: { deps: { config: {} } },
    version: "test",
    exit: () => {
      exits += 1;
    },
    mainLastContext: {},
    turnGuard: new TurnGuard(),
    turnLifecycle: { beginTurn: () => {}, endTurn: () => {} },
    clearTranscript: () => {},
    applySlashResult: async (_result: SlashResult) => {},
    slashLifecycle: { onSessionFinalize: () => {} },
    pushQueued: () => {},
  } as unknown as DispatchLoopDeps;
  const handleSlash = createHandleSlash(deps, () => {});
  const turnDispatch = {
    session: deps.session,
    submit: (text: string) => {
      handleSlash(text);
    },
  } as unknown as StringViewDispatch;
  const root = buildStringViewRoot({}, turnDispatch);
  const input = new FakeInput();
  const controller = openStringView(root, {
    stdin: input as unknown as NodeJS.ReadStream,
    stdout: new FakeOutput() as unknown as NodeJS.WriteStream,
    onExitRequest: () => {
      void confirmExit("description").then((leave) => {
        if (leave) controller.close();
      });
    },
  });
  openControllers.push(controller);
  return {
    input,
    exitCount: () => exits,
    /** The dialog's rows, from its title to its guide. */
    dialogRows: (): string[] => {
      const rows = root.render(WIDTH).map((row) => stripAnsi(row).trimEnd());
      const title = rows.indexOf("  Background work is running");
      if (title === -1) return [];
      const guide = rows.indexOf("  Enter to confirm · Esc to cancel", title);
      return rows.slice(title, guide + 1);
    },
  };
}

function exitPanelOpen(): boolean {
  return overlayStore.getState().openStack.at(-1)?.name === "exit";
}

describe("leaving while the model's background shell runs", () => {
  it("typed /exit lists the shell by its command, with one blank row around it", async () => {
    await startShellLikeTheModel();
    const app = openApp();

    app.input.send("/exit");
    app.input.send("\r");
    await waitUntil(exitPanelOpen);

    expect(app.dialogRows()).toEqual([
      "  Background work is running",
      "  The following will stop when you exit:",
      "",
      "  shell · sleep 400",
      "",
      "  ❯ 1. Exit and stop tasks",
      "    2. Stay",
      "",
      "  Enter to confirm · Esc to cancel",
    ]);

    app.input.send(ESCAPE);
    await delay(ESCAPE_FLUSH_MS);
    expect(exitPanelOpen()).toBe(false);
    expect(app.exitCount()).toBe(0);
  });

  it("Ctrl+C twice lists the same shell by the description its call gave it", async () => {
    await startShellLikeTheModel();
    const app = openApp();

    app.input.send(CTRL_C);
    app.input.send(CTRL_C);
    await waitUntil(exitPanelOpen);

    expect(app.dialogRows()).toContain("  shell · Sleep for 400 seconds");
  });
});

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Buffer } from "node:buffer";
import * as fs from "node:fs";
import {
  clear as clearBackgroundTasks,
  startShellTask,
} from "@/engine/background/tasks/background.ts";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import type { StringComponent } from "@/terminal-runtime/string-view/component.ts";
import {
  openStringView,
  type StringViewController,
} from "@/terminal-runtime/string-view/host/string-view-host.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { confirmExit } from "@/ui/panels/exit/string-view.ts";
import { StringViewOverlayHost } from "@/ui/panels/string-view-overlay-host.ts";

const CTRL_C = "\x03";
const CTRL_D = "\x04";
const ESCAPE = "\x1b";
const ENTER = "\r";
// A lone ESC waits out the decoder's ambiguity window before it reads as a key.
const ESCAPE_FLUSH_MS = 120;

class FakeOutput {
  columns = 80;
  rows = 30;
  written = "";

  write(bytes: string): boolean {
    this.written += bytes;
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
  while (overlayStore.getState().openStack.length > 0) overlayStack.closeTop();
  clearBackgroundTasks();
  (fs.writeSync as unknown as { mockRestore?: () => void }).mockRestore?.();
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The session as the app opens it: the overlay host in the frame, and exit keys asking first. */
function openSession() {
  spyOn(fs, "writeSync").mockImplementation(((_fd: number, data: string) =>
    Buffer.byteLength(data)) as typeof fs.writeSync);
  const input = new FakeInput();
  const output = new FakeOutput();
  const overlays = new StringViewOverlayHost();
  const root: StringComponent = {
    mount: (ctx) => overlays.mount(ctx),
    unmount: () => overlays.unmount(),
    render: (width) => ["prompt", ...overlays.render(width)],
  };
  let closed = false;
  const controller = openStringView(root, {
    stdin: input as unknown as NodeJS.ReadStream,
    stdout: output as unknown as NodeJS.WriteStream,
    onExitRequest: () => {
      void confirmExit("description").then((leave) => {
        if (leave) controller.close();
      });
    },
  });
  openControllers.push(controller);
  void controller.finished().then(() => {
    closed = true;
  });
  return {
    input,
    frame: () => stripAnsi(overlays.render(80).join("\n")),
    isClosed: async () => {
      await delay(0);
      return closed;
    },
  };
}

function runningShell(): void {
  startShellTask({ shellId: "b1", command: "sleep 300", parentToolCallId: "call-b1" });
}

function exitPanelOpen(): boolean {
  return overlayStore.getState().openStack.at(-1)?.name === "exit";
}

describe("exit keys with background work running", () => {
  for (const [chord, bytes] of [
    ["Ctrl+C", CTRL_C],
    ["Ctrl+D", CTRL_D],
  ] as const) {
    it(`leaves on a second ${chord} when nothing runs in the background`, async () => {
      const session = openSession();

      session.input.send(bytes);
      session.input.send(bytes);

      expect(exitPanelOpen()).toBe(false);
      expect(await session.isClosed()).toBe(true);
    });

    it(`asks on a second ${chord}, and Esc keeps the session`, async () => {
      runningShell();
      const session = openSession();

      session.input.send(bytes);
      session.input.send(bytes);

      expect(exitPanelOpen()).toBe(true);
      expect(session.frame()).toContain("Background work is running");
      expect(session.frame()).toContain("shell · sleep 300");
      expect(await session.isClosed()).toBe(false);

      session.input.send(ESCAPE);
      await delay(ESCAPE_FLUSH_MS);

      expect(exitPanelOpen()).toBe(false);
      expect(await session.isClosed()).toBe(false);
    });
  }

  it("leaves when Exit and stop tasks is confirmed", async () => {
    runningShell();
    const session = openSession();

    session.input.send(CTRL_C);
    session.input.send(CTRL_C);
    session.input.send(ENTER);

    expect(await session.isClosed()).toBe(true);
  });

  it("keeps the session on Stay", async () => {
    runningShell();
    const session = openSession();

    session.input.send(CTRL_D);
    session.input.send(CTRL_D);
    session.input.send("2");

    expect(exitPanelOpen()).toBe(false);
    expect(await session.isClosed()).toBe(false);
  });

  it("leaves when the exit key is pressed twice more over the question", async () => {
    runningShell();
    const session = openSession();

    session.input.send(CTRL_C);
    session.input.send(CTRL_C);
    session.input.send(CTRL_C);
    expect(session.frame()).toContain("Press Ctrl-C again to exit");
    session.input.send(CTRL_C);

    expect(await session.isClosed()).toBe(true);
  });
});

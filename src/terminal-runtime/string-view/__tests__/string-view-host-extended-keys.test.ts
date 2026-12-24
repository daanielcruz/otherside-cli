import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { env } from "@/kernel/std/proc/env.ts";
import { currentTerminalHandoff } from "@/terminal-runtime/host/terminal-handoff.ts";
import type { StringComponent } from "@/terminal-runtime/string-view/component.ts";
import {
  openStringView,
  type StringViewController,
} from "@/terminal-runtime/string-view/host/string-view-host.ts";
import {
  DISABLE_KITTY_KEYBOARD,
  ENABLE_KITTY_KEYBOARD,
  ENABLE_MODIFY_OTHER_KEYS,
} from "@/terminal-runtime/terminal/control-sequences.ts";

const EXTENDED_KEY_REQUEST =
  DISABLE_KITTY_KEYBOARD + ENABLE_KITTY_KEYBOARD + ENABLE_MODIFY_OTHER_KEYS;

class FakeOutput {
  columns = 80;
  rows = 24;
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

const savedTerminal = env.terminal;
let restored = "";
let controller: StringViewController | null = null;

beforeEach(() => {
  restored = "";
  spyOn(fs, "writeSync").mockImplementation(((_fd: number, data: string) => {
    restored += data;
    return Buffer.byteLength(data);
  }) as typeof fs.writeSync);
});

afterEach(async () => {
  controller?.close();
  await controller?.finished();
  controller = null;
  env.terminal = savedTerminal;
  (fs.writeSync as unknown as { mockRestore?: () => void }).mockRestore?.();
});

function openOn(terminal: string): FakeOutput {
  env.terminal = terminal;
  const output = new FakeOutput();
  const root: StringComponent = { render: () => ["row"] };
  controller = openStringView(root, {
    stdin: { isTTY: false } as unknown as NodeJS.ReadStream,
    stdout: output as unknown as NodeJS.WriteStream,
  });
  return output;
}

describe("session-local terminal version probe", () => {
  const query = "\x1b[>q";
  const reply = "\x1bP>|tmux 3.6a\x1b\\";
  const divider = `\x1b[38;5;244m${"─".repeat(80)}\x1b[39m`;
  const repeat = "─\x1b[79b";

  const originalSSH = env.isSSH;
  beforeEach(() => {
    env.isSSH = () => false;
  });
  afterEach(() => {
    env.isSSH = originalSSH;
  });

  function mount({ tty = true, raw = true } = {}) {
    const keys: string[] = [];
    const output = Object.assign(new FakeOutput(), { isTTY: tty });
    const input = Object.assign(new EventEmitter(), {
      isTTY: true,
      isRaw: false,
      setRawMode(enabled: boolean) {
        this.isRaw = enabled && raw;
      },
      resume() {},
      pause() {},
    });
    controller = openStringView(
      {
        render: () => ["", divider, "❯\u00a0 ", divider],
        caret: () => ({ row: 2, column: 2 }),
        handleKey: (key) => keys.push(key.sequence ?? ""),
      },
      {
        stdin: input as unknown as NodeJS.ReadStream,
        stdout: output as unknown as NodeJS.WriteStream,
      },
    );
    function send(text: string) {
      input.emit("data", Buffer.from(text));
    }
    function reset() {
      output.written = "";
      controller?.redraw();
      return output.written;
    }
    return { send, reset, keys, output };
  }

  it("does not wait for a reply or infer support from the terminal name", () => {
    env.terminal = "tmux";
    const { output, reset, send, keys } = mount();
    expect(output.written.split(query)).toHaveLength(2);
    expect(output.written).toContain(divider);
    expect(reset()).not.toContain(repeat);
    send("x" + reply.slice(0, -1));
    expect(reset()).not.toContain(repeat);
    send("\\y");
    expect(keys).toEqual(["x", "y"]);
    const frame = reset();
    expect(frame.split(repeat)).toHaveLength(3);
    expect(frame).not.toContain(query);
    const handoff = currentTerminalHandoff();
    handoff?.release();
    handoff?.reclaim();
    expect(reset()).not.toContain(repeat);
  });

  it.each([
    "tmux 3.6",
    "tmux 3.6a ",
    "tmux 3.6b",
    "xterm.js(6.0.0)",
    "",
  ])("keeps literal output on a different first reply: %s", (name) => {
    const { send, reset } = mount();
    send(`\x1bP>|${name}\x1b\\${reply}`);
    expect(reset()).not.toContain(repeat);
  });

  it("ignores a pasted report and refuses a reply delivered after release", () => {
    const { send, reset, keys } = mount();
    send(`\x1b[200~${reply}\x1b[201~`);
    expect(keys).toEqual([reply]);
    expect(reset()).not.toContain(repeat);
    const handoff = currentTerminalHandoff();
    handoff?.release();
    handoff?.reclaim();
    send(reply);
    expect(reset()).not.toContain(repeat);
  });

  it.each([
    { tty: false },
    { raw: false },
  ])("requires raw interactive input and TTY output", (options) => {
    const { output, send, reset } = mount(options);
    expect(output.written).not.toContain(query);
    send(reply);
    expect(reset()).not.toContain(repeat);
  });

  it("does not probe an SSH session", () => {
    env.isSSH = () => true;
    const { output, send, reset } = mount();
    expect(output.written).not.toContain(query);
    send(reply);
    expect(reset()).not.toContain(repeat);
  });

  it("does not probe a daemon", () => {
    const backend = process.env.OTHERSIDE_BACKGROUND_BACKEND;
    try {
      process.env.OTHERSIDE_BACKGROUND_BACKEND = "daemon";
      const { output, send, reset } = mount();
      expect(output.written).not.toContain(query);
      send(reply);
      expect(reset()).not.toContain(repeat);
    } finally {
      if (backend === undefined) delete process.env.OTHERSIDE_BACKGROUND_BACKEND;
      else process.env.OTHERSIDE_BACKGROUND_BACKEND = backend;
    }
  });
});

describe("string-view host extended key reporting", () => {
  it.each([
    "iTerm.app",
    "kitty",
    "WezTerm",
    "ghostty",
    "WarpTerminal",
    "tmux",
  ])("asks %s to report modified keys, again after every handoff", (terminal) => {
    const output = openOn(terminal);
    expect(output.written).toContain(EXTENDED_KEY_REQUEST);

    output.written = "";
    const handoff = currentTerminalHandoff();
    handoff?.release();
    expect(restored).toContain(DISABLE_KITTY_KEYBOARD);
    handoff?.reclaim();
    expect(output.written).toContain(EXTENDED_KEY_REQUEST);
  });

  it("leaves the keyboard protocol alone on a terminal that cannot honor it", () => {
    const output = openOn("Apple_Terminal");
    expect(output.written).not.toContain(ENABLE_KITTY_KEYBOARD);
    expect(output.written).not.toContain(ENABLE_MODIFY_OTHER_KEYS);
  });
});

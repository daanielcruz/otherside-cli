import { describe, expect, test } from "bun:test";
import { EventEmitter, once } from "node:events";
import { currentTerminalHandoff } from "@/terminal-runtime/host/terminal-handoff.js";
import type { StringComponent } from "@/terminal-runtime/string-view/component.js";
import { openStringView } from "@/terminal-runtime/string-view/host/string-view-host.js";
import { InlineRowPainter } from "@/terminal-runtime/string-view/row-emitter.js";
import {
  BEGIN_SYNCHRONIZED_OUTPUT,
  END_SYNCHRONIZED_OUTPUT,
} from "@/terminal-runtime/terminal/control-sequences.js";
import { AUTO_WRAP_OFF, AUTO_WRAP_ON } from "@/terminal-runtime/terminal/private-modes.js";

const NEL = "\x1bE";
const history = Array.from(
  { length: 900 },
  (_, row) => `\x1b[32m${row}: ${"é界".repeat(20)}\x1b[0m`,
);
const caret = { row: 0, column: 2 };
/** From the caret on the frame's first row to a fresh one under its second. */
const BELOW_FRAME = `\x1b[1B${NEL}`;

class Output extends EventEmitter {
  columns = 100;
  rows = 32;
  isTTY = true;
  writes: string[] = [];

  write(chunk: string | Buffer): boolean {
    this.writes.push(
      typeof chunk === "string" ? chunk : new TextDecoder("utf-8", { fatal: true }).decode(chunk),
    );
    this.emit("write");
    return true;
  }

  async untilWritten(text: string): Promise<void> {
    while (!this.writes.join("").includes(text)) await once(this, "write");
  }
}

function openSession(root: Partial<StringComponent> = {}) {
  const output = new Output();
  const input = Object.assign(new EventEmitter(), { isTTY: true, resume() {}, pause() {} });
  const controller = openStringView(
    {
      render: () => ["> ", "status"],
      caret: () => caret,
      snapshotScrollback: () => history,
      ...root,
    },
    {
      stdin: input as unknown as NodeJS.ReadStream,
      stdout: output as unknown as NodeJS.WriteStream,
    },
  );
  output.writes.length = 0;
  return { output, input, controller };
}

function synchronousSurface(draft = "", height = 32, rows = history): string {
  const painter = new InlineRowPainter();
  painter.invalidateTerminalMemory();
  const geometry = { width: 100, height, caret: { row: 0, column: 2 + draft.length } };
  return painter.paintScrollback(rows, [`> ${draft}`, "status"], geometry, true).bytes;
}

function expectedSurface(draft = "", height = 32): string {
  return synchronousSurface(draft, height).replace(history.join("\r\n"), history.join(NEL));
}

function expectCompleteReplacement(bytes: string, footer: string): void {
  expect(bytes).toStartWith(BEGIN_SYNCHRONIZED_OUTPUT);
  expect(bytes.split(BEGIN_SYNCHRONIZED_OUTPUT)).toHaveLength(2);
  expect(bytes.split(END_SYNCHRONIZED_OUTPUT)).toHaveLength(2);
  expect(bytes.split(footer)).toHaveLength(2);
  expect(bytes).toEndWith(`\r\x1b[2C${END_SYNCHRONIZED_OUTPUT}`);
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe.skipIf(process.platform !== "darwin")("large inline surface writes", () => {
  test("input between chunks reaches the first and only prompt before synchronization ends", async () => {
    let draft = "";
    const { controller, output, input } = openSession({
      render: () => [`> ${draft}`, "status"],
      caret: () => ({ row: 0, column: 2 + draft.length }),
      handleKey: (key) => {
        draft += key.sequence;
        return true;
      },
    });
    try {
      controller.redraw();
      expect(output.writes).toHaveLength(1);
      expect(output.writes[0]).toEndWith(NEL);
      input.emit("data", Buffer.from("abc"));
      expect(draft).toBe("abc");
      await output.untilWritten("> abc");
      for (const chunk of output.writes.slice(0, -2)) expect(chunk).toEndWith(NEL);
      expect(output.writes.join("")).toBe(expectedSurface("abc"));
      expect(output.writes.at(-1)).toEndWith(END_SYNCHRONIZED_OUTPUT);
      input.emit("data", Buffer.from("d"));
      await output.untilWritten("> abcd");
      expect(output.writes.at(-1)).not.toContain("\x1b[3J");
    } finally {
      controller.close();
    }
  });

  for (const failure of ["first", "middle", "footer"]) {
    test(`a failed ${failure} write releases the surface and the next paint restores history`, async () => {
      const { controller, output } = openSession();
      const write = output.write.bind(output);
      let failed = false;
      output.write = (bytes) => {
        const chunkIndex = failure === "first" ? 0 : 1;
        const target =
          failure === "footer" ? typeof bytes === "string" : output.writes.length === chunkIndex;
        if (!failed && target) {
          failed = true;
          if (failure === "footer") write(String(bytes).split(AUTO_WRAP_ON)[0] ?? "");
          throw new Error("Interrupted PTY write");
        }
        return write(bytes);
      };
      try {
        controller.redraw();
        await output.untilWritten(END_SYNCHRONIZED_OUTPUT);
        expect(failed).toBe(true);
        const restored = failure === "footer" ? AUTO_WRAP_ON : "";
        expect(output.writes.at(-1)).toBe(restored + END_SYNCHRONIZED_OUTPUT);
        if (failure === "footer") expect(output.writes.at(-2)).toContain(AUTO_WRAP_OFF);
        output.writes.length = 0;
        controller.repaint();
        await output.untilWritten(END_SYNCHRONIZED_OUTPUT);
        expect(output.writes.join("")).toBe(expectedSurface());
      } finally {
        controller.close();
      }
    });
  }

  for (const action of ["resume", "close", "release"]) {
    test(`a backpressured surface waits for drain and detaches on ${action}`, async () => {
      const { controller, output } = openSession();
      const write = output.write.bind(output);
      output.write = (bytes) => {
        output.write = write;
        write(bytes);
        return false;
      };
      try {
        controller.redraw();
        await nextTurn();
        expect(output.writes).toHaveLength(1);
        expect(output.listenerCount("drain")).toBe(1);
        if (action === "close") controller.close();
        if (action === "release") currentTerminalHandoff()?.release();
        if (action === "resume") output.emit("drain");
        await output.untilWritten(END_SYNCHRONIZED_OUTPUT);
        expect(output.listenerCount("drain")).toBe(0);
        const completed = output.writes.join("");
        expect(completed).toStartWith(expectedSurface());
        output.emit("drain");
        await nextTurn();
        expect(output.writes.join("")).toBe(completed);
      } finally {
        controller.close();
      }
    });
  }

  test("only a clipped UTF-8 prefix of at least 16 KiB uses NEL", async () => {
    const rows = [...Array<string>(100).fill("é".repeat(80)), "x".repeat(99) + "…"];
    const reset = BEGIN_SYNCHRONIZED_OUTPUT + "\x1b[2J\x1b[H\x1b[3J";
    const missing = 16 * 1024 - Buffer.byteLength(reset + rows.join("\r\n"));
    rows.push("x".repeat(missing - 3));
    const { controller, output } = openSession({
      snapshotScrollback: () => rows.with(100, "x".repeat(150)),
    });
    try {
      controller.redraw();
      expect(Buffer.byteLength(reset + rows.join("\r\n"))).toBe(16383);
      expect(output.writes).toEqual([synchronousSurface("", 32, rows)]);
      output.writes.length = 0;
      rows[0] += "x";
      controller.redraw();
      await output.untilWritten(END_SYNCHRONIZED_OUTPUT);
      const expected = reset + rows.join(NEL);
      expect(Buffer.byteLength(expected)).toBe(16384);
      expect(output.writes.slice(0, -1).join("")).toBe(expected);
      expect(output.writes.at(-1)).toStartWith(`\r\n${AUTO_WRAP_OFF}> \r\nstatus`);
      expect(output.writes.at(-1)).not.toContain(NEL);
    } finally {
      controller.close();
    }
  });

  test("a row larger than 1 KiB goes out intact and the next chunk resumes at the budget", async () => {
    const longRow = `\x1b[35m${"界".repeat(400)}\x1b[0m`;
    const rows = ["first", longRow, ...history.slice(0, 160)];
    const { controller, output } = openSession({ snapshotScrollback: () => rows });
    try {
      output.columns = 820;
      controller.redraw();
      await output.untilWritten(END_SYNCHRONIZED_OUTPUT);
      expect(output.writes[0]).toEndWith("first" + NEL);
      expect(output.writes[1]).toBe(longRow + NEL);
      expect(output.writes.slice(2).every((chunk) => Buffer.byteLength(chunk) <= 1024)).toBe(true);
      expect(output.writes.join("")).toContain(rows.join(NEL));
    } finally {
      controller.close();
    }
  });

  test("a newly settled row joins the same synchronized frame before the prompt", async () => {
    let settled = false;
    const { controller, output } = openSession({
      takeScrollbackBatch: () => {
        if (!settled) return { mode: "idle" };
        settled = false;
        return { mode: "add", rows: ["new entry"] };
      },
    });
    try {
      controller.redraw();
      settled = true;
      controller.repaint();
      await output.untilWritten(END_SYNCHRONIZED_OUTPUT);
      const bytes = output.writes.join("");
      expect(bytes).toBe(expectedSurface().replace(AUTO_WRAP_OFF, `new entry\r\n${AUTO_WRAP_OFF}`));
      expect(bytes.split(AUTO_WRAP_OFF)).toHaveLength(2);
      expect(bytes).toContain(`new entry\r\n${AUTO_WRAP_OFF}> \r\nstatus${AUTO_WRAP_ON}`);
      expect(settled).toBe(false);
    } finally {
      controller.close();
    }
  });

  test("an owner switch never puts the incoming footer under the old history", async () => {
    let detail = false;
    let switched = false;
    const { controller, output } = openSession({
      render: () => [detail ? "reader footer" : "draft"],
      takeScrollbackBatch: () => {
        if (!detail || switched) return { mode: "idle" };
        switched = true;
        return { mode: "switch", rows: ["reader history"] };
      },
    });
    try {
      controller.redraw();
      detail = true;
      controller.repaint();
      await output.untilWritten("reader footer");
      const bytes = output.writes.join("");
      expect(bytes).not.toContain("draft");
      expectCompleteReplacement(bytes, "reader footer");
      expect(bytes).toContain("reader history");
      expect(bytes.indexOf("reader footer")).toBeGreaterThan(bytes.indexOf("reader history"));
    } finally {
      controller.close();
    }
  });

  test("resizes and clears coalesce into one redraw of the latest owner and width", async () => {
    let owner = "main";
    const widths: number[] = [];
    const { controller, output, input } = openSession({
      handleKey: (key) => {
        if (key.ctrl && key.name === "o") owner = "detail";
        return true;
      },
      snapshotScrollback: (width) => {
        widths.push(width);
        return owner === "main" ? history : [`${owner}-${width}`];
      },
    });
    try {
      controller.redraw();
      output.columns = 120;
      output.emit("resize");
      controller.redraw();
      input.emit("data", Buffer.from("\x0f"));
      output.columns = 144;
      output.emit("resize");
      controller.repaint();
      await output.untilWritten("detail-144");
      expect(widths).toEqual([100, 144]);
      expectCompleteReplacement(output.writes.join(""), "> \r\nstatus");
      expect(output.writes.at(-1)).toContain("detail-144");
    } finally {
      controller.close();
    }
  });

  test("close finishes the live frame on a small screen before resolving", async () => {
    const { controller, output } = openSession();
    output.rows = 2;
    controller.redraw();
    const finished = controller.finished();
    controller.close();
    await finished;
    expect(output.writes.join("")).toBe(expectedSurface("", 2) + BELOW_FRAME);
    await nextTurn();
    expect(output.writes.join("")).toBe(expectedSurface("", 2) + BELOW_FRAME);
  });

  test("a geometry change visible before its resize event replaces the pending footer", async () => {
    const { controller, output } = openSession({ render: (width) => [`> ${width}`, "status"] });
    try {
      controller.redraw();
      output.columns = 80;
      await output.untilWritten(END_SYNCHRONIZED_OUTPUT);
      const bytes = output.writes.join("");
      expectCompleteReplacement(bytes, "> 80\r\nstatus");
      expect(bytes).not.toContain("> 100");
      expect(bytes.split(AUTO_WRAP_OFF)).toHaveLength(2);
      expect(bytes.split(AUTO_WRAP_ON)).toHaveLength(2);
    } finally {
      controller.close();
    }
  });

  test("a second long resize replaces the first without closing the update early", async () => {
    const { controller, output } = openSession({ render: (width) => [`> ${width}`, "status"] });
    try {
      output.emit("resize");
      output.columns = 120;
      output.emit("resize");
      await output.untilWritten(END_SYNCHRONIZED_OUTPUT);
      const bytes = output.writes.join("");
      expectCompleteReplacement(bytes, "> 120\r\nstatus");
      expect(bytes).not.toContain("> 100");
    } finally {
      controller.close();
    }
  });

  for (const action of ["close", "release"]) {
    test(`${action} completes a pending resize and clear before handing back the terminal`, async () => {
      const { controller, output } = openSession({ render: (width) => [`> ${width}`, "status"] });
      try {
        controller.redraw();
        output.columns = 120;
        output.emit("resize");
        controller.redraw();
        if (action === "close") controller.close();
        else currentTerminalHandoff()?.release();
        const drained = output.writes.join("");
        if (action === "close") expect(drained).toEndWith(BELOW_FRAME);
        expectCompleteReplacement(
          action === "close" ? drained.replace(BELOW_FRAME, "") : drained,
          "> 120\r\nstatus",
        );
        expect(drained).not.toContain("> 100");
        await nextTurn();
        expect(output.writes.join("")).toBe(drained);
      } finally {
        controller.close();
      }
    });
  }

  test("handoff drains before release, silences paints and regenerates after reclaim", async () => {
    const { controller, output } = openSession();
    try {
      const handoff = currentTerminalHandoff();
      controller.redraw();
      handoff?.release();
      expect(output.writes.join("")).toBe(expectedSurface());
      output.writes.length = 0;
      output.emit("resize");
      controller.repaint();
      controller.redraw();
      await nextTurn();
      expect(output.writes).toHaveLength(0);
      handoff?.reclaim();
      await output.untilWritten(END_SYNCHRONIZED_OUTPUT);
      expect(output.writes.slice(1).join("")).toBe(expectedSurface());
    } finally {
      controller.close();
    }
  });
});

test("an interrupted prompt diff restores wrap and invalidates the recorded frame", async () => {
  let draft = "";
  const { controller, output } = openSession({
    render: () => [`> ${draft}`, "status"],
    snapshotScrollback: () => ["settled"],
  });
  try {
    const write = output.write.bind(output);
    output.write = (bytes) => {
      output.write = write;
      write(String(bytes).split(AUTO_WRAP_ON)[0] ?? "");
      throw new Error("Interrupted prompt write");
    };
    draft = "next";
    controller.repaint();
    await output.untilWritten(END_SYNCHRONIZED_OUTPUT);
    expect(output.writes[0]).toEndWith(AUTO_WRAP_OFF + "> next");
    expect(output.writes[1]).toBe(AUTO_WRAP_ON + END_SYNCHRONIZED_OUTPUT);
    output.writes.length = 0;
    controller.repaint();
    await output.untilWritten(END_SYNCHRONIZED_OUTPUT);
    expect(output.writes.join("")).toContain("settled");
    expectCompleteReplacement(output.writes.join(""), "> next\r\nstatus");
  } finally {
    controller.close();
  }
});

test("a failed abort retries wrap restoration before any new history", () => {
  const { controller, output } = openSession({ snapshotScrollback: () => ["settled"] });
  const write = output.write.bind(output);
  try {
    output.write = (bytes) => {
      if (!output.writes.length) write(String(bytes).split(AUTO_WRAP_ON)[0] ?? "");
      throw new Error("Disconnected PTY");
    };
    controller.redraw();
    expect(output.writes[0]).toContain(AUTO_WRAP_OFF);
    expect(output.writes[0]).not.toContain(AUTO_WRAP_ON);
    controller.redraw();
    expect(output.writes).toHaveLength(1);
    output.write = write;
    controller.redraw();
    expect(output.writes[1]).toBe(AUTO_WRAP_ON + END_SYNCHRONIZED_OUTPUT);
    expect(output.writes[2]).toStartWith(BEGIN_SYNCHRONIZED_OUTPUT);
    expect(output.writes[2]).toContain("settled");
    expect(output.writes[2]).toEndWith(END_SYNCHRONIZED_OUTPUT);
  } finally {
    controller.close();
  }
});

test("small TTY redraws and non-TTY output use a single synchronous write", () => {
  let rows = ["short"];
  const { controller, output } = openSession({ snapshotScrollback: () => rows });
  try {
    controller.redraw();
    expect(output.writes).toHaveLength(1);
    expect(output.writes[0]).toEndWith(END_SYNCHRONIZED_OUTPUT);
    output.writes.length = 0;
    rows = history.slice(0, 80);
    controller.redraw();
    expect(output.writes).toEqual([synchronousSurface("", 32, rows)]);
    expect(output.writes[0]).toContain(rows.join("\r\n"));
    output.writes.length = 0;
    output.isTTY = false;
    rows = history;
    controller.redraw();
    expect(output.writes).toEqual([synchronousSurface()]);
    expect(output.writes[0]).toContain(rows.join("\r\n"));
  } finally {
    controller.close();
  }
});

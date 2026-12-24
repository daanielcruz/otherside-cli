import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { ModelTerminal } from "@/terminal-runtime/string-view/__tests__/model-terminal.ts";
import type { ScrollbackBatch } from "@/terminal-runtime/string-view/component.js";
import { openStringView } from "@/terminal-runtime/string-view/host/string-view-host.js";

const COLUMNS = 40;
const ROWS = 12;
const prompt = ["> ", "status"];
// The terminal reads rows back without trailing blanks.
const shownPrompt = [">", "status"];
const conversation = Array.from({ length: 60 }, (_, row) => `row ${row}`);

class Output extends EventEmitter {
  columns = COLUMNS;
  rows = ROWS;
  isTTY = true;
  writes: string[] = [];

  write(chunk: string | Buffer): boolean {
    this.writes.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    return true;
  }
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function openConversation() {
  let pending: ScrollbackBatch = { mode: "reflow", rows: conversation };
  const output = new Output();
  const input = Object.assign(new EventEmitter(), { isTTY: true, resume() {}, pause() {} });
  const controller = openStringView(
    {
      render: () => prompt,
      caret: () => ({ row: 0, column: 2 }),
      takeScrollbackBatch: () => {
        const batch = pending;
        pending = { mode: "idle" };
        return batch;
      },
    },
    {
      stdin: input as unknown as NodeJS.ReadStream,
      stdout: output as unknown as NodeJS.WriteStream,
    },
  );
  const terminal = new ModelTerminal(ROWS, 0, [], COLUMNS);
  // The first write only negotiates terminal modes.
  const flush = () => {
    for (const bytes of output.writes.splice(0)) terminal.feed(bytes);
  };
  output.writes.shift();
  flush();
  const rewind = async (kept: number) => {
    pending = { mode: "reflow", rows: conversation.slice(0, kept) };
    controller.repaint();
    await nextTurn();
    flush();
  };
  return { controller, terminal, rewind };
}

test("a rewind deeper than the viewport shows the retained conversation above the prompt and drops the rest from history", async () => {
  const { controller, terminal, rewind } = openConversation();
  expect(terminal.visible()).toEqual([
    ...conversation.slice(-(ROWS - prompt.length)),
    ...shownPrompt,
  ]);

  await rewind(20);

  expect(terminal.visible()).toEqual([
    ...conversation.slice(20 - (ROWS - prompt.length), 20),
    ...shownPrompt,
  ]);
  expect(terminal.scrollback()).toEqual(conversation.slice(0, 20 - (ROWS - prompt.length)));
  controller.close();
});

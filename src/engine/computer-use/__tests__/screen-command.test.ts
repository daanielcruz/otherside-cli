import { expect, test } from "bun:test";
import {
  createCommandStream,
  parseScreenCommand,
  type ScreenCommand,
  withinFrame,
} from "../screen-command.ts";

const valid: [string, ScreenCommand][] = [
  ["move 1 2", { kind: "move", x: 1, y: 2 }],
  ["move 1,2", { kind: "move", x: 1, y: 2 }],
  ["move +2,-3", { kind: "move", dx: 2, dy: -3 }],
  ["double", { kind: "double", current: true }],
  ["click", { kind: "click", current: true, button: "left", count: 1 }],
  ["click right x2", { kind: "click", current: true, button: "right", count: 2 }],
  ["scroll 2,-3", { kind: "scroll", current: true, dx: -3, dy: 2 }],
  ["scroll -2", { kind: "scroll", current: true, dx: 0, dy: -2 }],
  ["sleep", { kind: "wait", ms: 250 }],
  ["sleep 12", { kind: "wait", ms: 12 }],
  ["inspect 1 2 3 4", { kind: "inspect", x: 1, y: 2, width: 3, height: 4 }],
  ["hotkey spotlight", { kind: "hotkey", name: "spotlight" }],
  ['text "abc"', { kind: "type", text: "abc" }],
  ['fill "abc"', { kind: "fill", text: "abc" }],
  ['confirm "abc"', { kind: "confirm", text: "abc" }],
  ['stop "abc"', { kind: "stop", text: "abc" }],
  [" - MoVe 0  2 ", { kind: "move", x: 0, y: 2 }],
  ["12. click 1 2", { kind: "click", x: 1, y: 2, button: "left", count: 1 }],
  ["click 1 2 middle x3", { kind: "click", x: 1, y: 2, button: "middle", count: 3 }],
  ["click 1 2 x2", { kind: "click", x: 1, y: 2, button: "left", count: 2 }],
  ["click 1 2 right", { kind: "click", x: 1, y: 2, button: "right", count: 1 }],
  ["double 2 3", { kind: "double", x: 2, y: 3 }],
  ["drag 1 2 3 4", { kind: "drag", x1: 1, y1: 2, x2: 3, y2: 4 }],
  ["scroll 1 2 -1200 1200", { kind: "scroll", x: 1, y: 2, dx: -1200, dy: 1200 }],
  [String.raw`type " a\"b\\c\n\t "`, { kind: "type", text: ' a"b\\c\n\t ' }],
  ["press CMD+shift+w", { kind: "press", key: "cmd+shift+w" }],
  ["hold shift", { kind: "hold", key: "shift" }],
  ["release shift", { kind: "release", key: "shift" }],
  ["hold mouse", { kind: "hold", button: "left" }],
  ["hold mouse right", { kind: "hold", button: "right" }],
  ["release mouse", { kind: "release", mouse: true }],
  ["wait 0", { kind: "wait", ms: 0 }],
  ["wait 10000", { kind: "wait", ms: 10000 }],
  ['open "My folder"', { kind: "open", target: "My folder" }],
  ['say "hi"', { kind: "say", text: "hi" }],
  ['done "ok"', { kind: "done", text: "ok" }],
];
test.each(valid)("parse %s", (line, expected) => {
  expect(parseScreenCommand(line)).toEqual(expected);
  const stream = createCommandStream();
  expect([...Array.from(line).flatMap(stream.push), ...stream.end()]).toEqual([expected]);
});
test.each([
  "unknown",
  "move 1",
  "move -1 2",
  "move 0 1.5",
  "move 1e2 0",
  "move Infinity 0",
  "move NaN 0",
  "move 1 2 3",
  "move 1,2 fast",
  "move +2,3",
  "move 2,3 slow",
  "click middle x4",
  "double left",
  "scroll 2,",
  "scroll 1201",
  "sleep -1",
  "inspect 1 1 0 2",
  "hotkey unknown",
  "confirm bad",
  'stop ""',
  'fill ""',
  "text literal",
  "click 1 2 left x0",
  "click 1 2 x4",
  "click 1 2 x2 left",
  "click 1 2 other",
  "click 1 2 right x1 extra",
  "double 1 2 x2",
  "drag 1 2 3",
  "drag 1 2 3 -4",
  "scroll 0 1 -1201 1",
  "scroll 0 1 1 1201",
  "scroll 1 2 3 4 5",
  "wait -1",
  "wait 10001",
  "wait 1.1",
  "wait 0 more",
  "press",
  "press cmd++w",
  "press a b",
  "hold a+b",
  "hold mouse bad",
  "hold mouse right x2",
  "release mouse left",
  'type "missing',
  'type "a" "b"',
  String.raw`type "\r"`,
  'type "a\x00"',
  'type "\x7f"',
  'type "\u0085"',
  "say hi",
  'open "A" b',
  "done",
])("reject %s", (line) => {
  expect(parseScreenCommand(line)).toEqual({ kind: "invalid", reason: expect.any(String) });
});

test("limits count UTF-8 bytes for typing and characters for messages", () => {
  for (const kind of ["type", "say", "done"] as const) {
    const text = "é".repeat(kind === "type" ? 32768 : 2000);
    expect(parseScreenCommand(`${kind} "${text}"`).kind).toBe(kind);
    expect(parseScreenCommand(`${kind} "${text}a"`).kind).toBe("invalid");
  }
});

test("all byte splits preserve order and ignore fences, blanks and everything after done", () => {
  const lines = ["click 10 20", 'type "é"', "bad", "wait 1", 'done "ok"'];
  const bytes = new TextEncoder().encode(
    "```text\r\n \n" + lines.join("\r\n") + "\n```\nclick 1 1\nwait 2",
  );
  for (let i = 0; i <= bytes.length; i++) {
    const stream = createCommandStream();
    const decoder = new TextDecoder();
    expect([
      ...stream.push(decoder.decode(bytes.slice(0, i), { stream: true })),
      ...stream.push(decoder.decode(bytes.slice(i))),
      ...stream.push("wait 3\n"),
      ...stream.end(),
    ]).toEqual(lines.map(parseScreenCommand));
  }
});
test("only newline or end commits a command", () => {
  const stream = createCommandStream();
  expect(stream.push("click 10 2")).toEqual([]);
  expect(stream.push("0\nwait 1")).toEqual([parseScreenCommand("click 10 20")]);
  expect(stream.end()).toEqual([{ kind: "wait", ms: 1 }]);
  expect(stream.end()).toEqual([]);
});

test("frame bounds apply to both drag endpoints but not scroll deltas", () => {
  for (const line of ["click 0 0", "double 9 4", "drag 0 0 9 4", "scroll 9 4 -20 50", "wait 0"])
    expect(withinFrame(parseScreenCommand(line), 10, 5)).toBe(true);
  for (const line of [
    "move 10 0",
    "click 0 5",
    "drag 10 0 0 0",
    "drag 0 5 0 0",
    "drag 0 0 10 0",
    "drag 0 0 0 5",
    "bad",
  ])
    expect(withinFrame(parseScreenCommand(line), 10, 5)).toBe(false);
});

test("key names a model commonly writes become the helper's names", () => {
  expect(parseScreenCommand("press enter")).toEqual({ kind: "press", key: "return" });
  expect(parseScreenCommand("press Command+Backspace")).toEqual({
    kind: "press",
    key: "cmd+delete",
  });
  expect(parseScreenCommand("hold option")).toEqual({ kind: "hold", key: "alt" });
});

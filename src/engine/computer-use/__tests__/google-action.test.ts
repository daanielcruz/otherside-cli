import { expect, test } from "bun:test";
import { ActionRefusal, translateGoogleAction } from "../google-action.ts";

const frame = { width: 1920, height: 750 };
const point = { x: 999, y: 0 };
const pixel = { x: 1918, y: 0 };
function translate(name: string, args: Record<string, unknown> = {}) {
  return translateGoogleAction({ name, arguments: args }, frame);
}
for (const [name, button, count] of [
  ["click", "left", 1],
  ["triple_click", "left", 3],
  ["right_click", "right", 1],
  ["middle_click", "middle", 1],
] as const) {
  test(`${name} on the top edge`, () =>
    expect(translate(String(name), point).commands).toEqual([
      { kind: "click", button, count, ...pixel },
    ]));
}
test("double click and movement", () => {
  expect(translate("double_click", point).commands).toEqual([{ kind: "double", ...pixel }]);
  const move = { kind: "move", ...pixel } as const;
  expect(translate("move", point).commands).toEqual([move]);
  expect(translate("mouse_down", point).commands).toEqual([move, { kind: "hold", button: "left" }]);
  expect(translate("mouse_up", point).commands).toEqual([move, { kind: "release", mouse: true }]);
});
test("drag uses independent axes", () =>
  expect(
    translate("drag_and_drop", { start_x: 0, start_y: 999, end_x: 500, end_y: 500 }).commands,
  ).toEqual([{ kind: "drag", x1: 0, y1: 749, x2: 960, y2: 375 }]));
test("typing only submits on request", () => {
  const type = { kind: "type", text: "hello" } as const;
  expect(translate("type", { text: "hello" }).commands).toEqual([type]);
  expect(translate("type", { text: "hello", press_enter: true }).commands).toEqual([
    type,
    { kind: "press", key: "return" },
  ]);
});
test("supported shortcuts", () => {
  expect(translate("press_key", { key: "Enter" }).commands).toEqual([
    { kind: "press", key: "return" },
  ]);
  expect(translate("key_down", { key: "Meta" }).commands).toEqual([{ kind: "hold", key: "cmd" }]);
  expect(translate("key_up", { key: "Control" }).commands).toEqual([
    { kind: "release", key: "ctrl" },
  ]);
  expect(translate("hotkey", { keys: ["Meta", "Shift", "A"] }).commands).toEqual([
    { kind: "press", key: "cmd+shift+a" },
  ]);
});
test("wait and refresh", () => {
  expect(translate("wait").commands).toEqual([{ kind: "wait", ms: 1000 }]);
  expect(translate("take_screenshot").commands).toEqual([{ kind: "wait", ms: 0 }]);
});
test("scroll signs and default magnitude", () => {
  for (const [direction, dx, dy] of [
    ["up", 0, -300],
    ["down", 0, 300],
    ["left", -300, 0],
    ["right", 300, 0],
  ] as const)
    expect(translate("scroll", { ...point, direction }).commands).toEqual([
      { kind: "scroll", ...pixel, dx, dy },
    ]);
  expect(
    translate("scroll", { ...point, direction: "left", magnitude_in_pixels: 999 }).commands[0],
  ).toMatchObject({ dx: -999 });
});
test("open keeps safety and short intent", () => {
  for (const decision of ["allowed", "blocked", "require_confirmation"] as const) {
    const safety = { decision, explanation: "check" };
    expect(
      translate("open", { target: "Finder", intent: "Open\nFinder", safety_decision: safety }),
    ).toEqual({ commands: [{ kind: "open", target: "Finder" }], intent: "Open Finder", safety });
  }
});
test("refuse unsupported input", () => {
  expect(() => translate("press_key", { key: "F1" })).toThrow(ActionRefusal);
  expect(() => translate("hotkey", { keys: ["Meta", "cmd", "A"] })).toThrow(ActionRefusal);
  expect(() => translate("open", { target: "http://example.org" })).toThrow(ActionRefusal);
  expect(() => translate("click", { ...point, safety_decision: { decision: "maybe" } })).toThrow(
    ActionRefusal,
  );
  for (const x of [-1, 1000, 0.5])
    expect(() => translate("click", { x, y: 0 })).toThrow(ActionRefusal);
});

import { expect, test } from "bun:test";
import { runWindowCommand } from "../index.ts";
import { decodeResult, encodeCommand, type WindowCommand, WindowRefusal } from "../protocol.ts";
import { identity, mutation, observe } from "./fixture.ts";

const snapshot = {
  ...identity,
  width: 1280,
  height: 720,
  jpeg: "/9j/2Q==",
  app: { name: "Editor", pid: 1, bundleId: "" },
};
function decode(result: unknown, command: WindowCommand = observe) {
  return decodeResult(Buffer.from(JSON.stringify(result)), command);
}
test("screen commands encode as a single line with strict action arguments", () => {
  for (const command of [observe, mutation, { ...observe, waitMs: 10000, ...identity }])
    expect(Buffer.from(encodeCommand(command)).toString()).toEndWith("\n");
  const target = { scope: "screen", ...identity };
  for (const command of [
    { ...target, action: "type", text: "a\nb" },
    { ...target, action: "type", text: "a".repeat(2001) },
    { ...target, action: "scroll", x: 1, y: 2, deltaX: 0, deltaY: 0 },
    { ...target, action: "drag", x: 1, y: 2, endX: 1, endY: 2 },
    { ...observe, waitMs: 10001 },
    { ...observe, x: 0 },
    { ...mutation, frame: "bad" },
    { ...mutation, display: undefined },
    // The helper has one way to deliver input; a pointer choice is no longer part of a command.
    { ...mutation, mode: "background" },
    { ...mutation, pid: 1 },
    { ...mutation, key: undefined },
    { ...mutation, waitMs: 0 },
    { ...mutation, action: "move", x: 1, y: 2 },
  ])
    expect(() => encodeCommand(command as WindowCommand)).toThrow("Invalid Computer Use command");
});
test("accepts optional hints, unchanged frames and normalized pointer feedback", () => {
  expect(decode(snapshot)).toEqual({ ...snapshot, app: { name: "Editor" } });
  expect(decode({ ...snapshot, elements: "hint" })).toMatchObject({ elements: "hint" });
  expect(
    decode({ unchanged: true, frame: identity.frame }, { ...observe, ...identity }),
  ).toHaveProperty("unchanged");
  expect(decode({ acted: true, pointer: { x: 0, y: 1 } }, mutation)).toHaveProperty("acted");
});
test("rejects wrong display, stale frame, malformed replies and unexpected properties", () => {
  for (const result of [
    { ...snapshot, display: 99 },
    { ...snapshot, width: 1281 },
    { ...snapshot, jpeg: "bad" },
    { ...snapshot, app: {} },
    { ...snapshot, pid: 1 },
    { acted: true },
    { unchanged: true, frame: "b".repeat(64) },
  ])
    expect(() => decode(result, { ...observe, ...identity })).toThrow(
      "Invalid Computer Use helper response",
    );
  expect(() => decode(snapshot, mutation)).toThrow();
  expect(() => decode({ acted: true, pointer: { x: 1.1, y: 0 } }, mutation)).toThrow();
  expect(() => decodeResult(Buffer.from("private text"), observe)).toThrow("invalid JSON");
  expect(() => decode({ error: "Secure keyboard input is active." })).toThrow(WindowRefusal);
});
test("unbound or cancelled operations never start the helper", async () => {
  await expect(runWindowCommand(observe, new AbortController().signal)).rejects.toThrow(
    WindowRefusal,
  );
  await expect(runWindowCommand(observe, AbortSignal.abort())).rejects.toThrow();
});

test("validates screen control commands and matches their replies", () => {
  const scope = "screen";
  const poll = { scope, action: "poll" } as const;
  const open = { scope, action: "open", target: "Editor" } as const;
  const status = { scope, action: "status", state: "working" } as const;
  const hold = { scope, action: "hold", key: "cmd" } as const;
  const release = { scope, action: "release", button: "middle", x: 3, y: 4, ...identity } as const;
  for (const command of [open, status, hold, { ...hold, ...identity }, release]) {
    expect(encodeCommand(command)).not.toBeEmpty();
    expect(decode({ acted: true }, command)).toEqual({ acted: true });
  }
  expect(encodeCommand(poll)).not.toBeEmpty();
  expect(decode({ stopped: false, paused: true }, poll)).toHaveProperty("paused", true);
  expect(decode({ ...snapshot, monitor: true })).toHaveProperty("monitor", true);
  expect(
    decode({ unchanged: true, monitor: false, frame: identity.frame }, { ...observe, ...identity }),
  ).toHaveProperty("monitor", false);
  expect(decode({ acted: true, pointer: { x: 1, y: 0 } }, release)).toHaveProperty("pointer");
  for (const command of [
    { ...poll, mode: "drive" },
    { ...status, state: "bad" },
    { ...open, ...identity },
    { ...hold, frame: identity.frame },
    { ...release, key: "cmd" },
    { ...release, x: undefined },
    { ...release, button: "bad" },
  ])
    expect(() => encodeCommand(command as WindowCommand)).toThrow();
  for (const command of [open, status])
    expect(() => decode({ acted: true, pointer: { x: 1, y: 0 } }, command)).toThrow();
  expect(() => decode({ ...snapshot, monitor: 1 })).toThrow();
  expect(() => decode({ acted: true }, poll)).toThrow();
  expect(() => decode({ paused: false }, poll)).toThrow();
  expect(() => decode({ paused: false, stopped: false }, hold)).toThrow();
});

test("strict detail and shortcut contracts", () => {
  const inspect = {
    scope: "screen",
    action: "inspect",
    ...identity,
    x: 0,
    y: 1,
    width: 2,
    height: 3,
  } as const;
  const hotkey = { scope: "screen", action: "hotkey", name: "spotlight" } as const;
  const move = { scope: "screen", action: "move", ...identity, x: 1, y: 2 } as const;
  for (const command of [inspect, hotkey, move]) expect(encodeCommand(command)).toBeDefined();
  for (const command of [
    { ...inspect, width: 0 },
    { ...hotkey, name: "" },
    { ...move, speed: 1 },
  ])
    expect(() => encodeCommand(command as unknown as WindowCommand)).toThrow();
  const detail = { width: 2, height: 3, jpeg: snapshot.jpeg };
  expect(decode(detail, inspect)).toEqual(detail);
  expect(() => decode(detail)).toThrow();
  expect(() => decode(snapshot, inspect)).toThrow();
  expect(decode({ acted: true }, hotkey)).toEqual({ acted: true });
  expect(() => decode({ acted: true, pointer: { x: 0, y: 1 } }, hotkey)).toThrow();
});

const live = { scope: "screen", stream: true } as const;

test("live stream inputs address stream pixels without an observation frame", () => {
  for (const command of [
    { ...live, action: "click", x: 10, y: 20, button: "left" },
    { ...live, action: "move", x: 10, y: 20 },
    { ...live, action: "type", text: "Café 42" },
    { ...live, action: "key", key: "cmd+a" },
    { ...live, action: "hold", key: "cmd" },
    { ...live, action: "drag", x: 1, y: 2, endX: 5, endY: 5 },
    { ...live, action: "scroll", x: 1, y: 2, deltaX: 0, deltaY: -240 },
    { ...live, action: "release", key: "cmd" },
    { scope: "screen", action: "stream", pid: 42 },
    { scope: "screen", action: "stream_stop" },
    { scope: "screen", action: "resume" },
  ] as const)
    expect(Buffer.from(encodeCommand(command)).toString()).toEndWith("\n");
});

test("live stream inputs refuse frames, drags and malformed text", () => {
  for (const command of [
    { ...live, action: "click", x: 10, y: 20, ...identity },
    { ...live, action: "drag", x: 1, y: 2, endX: 1, endY: 2 },
    { ...live, action: "scroll", x: 1, y: 2, deltaX: 0, deltaY: 0 },
    { ...live, action: "type", text: "a\nb" },
    { ...live, action: "hold", button: "left", x: 1, y: 2 },
    { ...live, stream: false, action: "move", x: 1, y: 2 },
    { scope: "screen", action: "stream", pid: 0 },
    { scope: "screen", action: "stream_stop", pid: 42 },
  ])
    expect(() => encodeCommand(command as unknown as WindowCommand)).toThrow(
      "Invalid Computer Use command",
    );
});

test("only a stream start answers with the stream size", () => {
  const start = { scope: "screen", action: "stream", mode: "background" } as const;
  expect(decode({ stream: { width: 720, height: 508 } }, start)).toEqual({
    stream: { width: 720, height: 508 },
  });
  expect(() => decode({ acted: true }, start)).toThrow("Invalid Computer Use helper response");
  expect(() => decode({ stream: { width: 720, height: 508 } }, observe)).toThrow(
    "Invalid Computer Use helper response",
  );
  expect(decode({ acted: true }, { scope: "screen", action: "stream_stop" })).toEqual({
    acted: true,
  });
  expect(() =>
    decode({ acted: true, pointer: { x: 0, y: 0 } }, { scope: "screen", action: "resume" }),
  ).toThrow("Invalid Computer Use helper response");
});

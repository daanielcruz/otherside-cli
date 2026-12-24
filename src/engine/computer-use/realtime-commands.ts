import { z } from "zod";
import {
  isWindowCommand,
  type WindowCommand,
  WindowRefusal,
  type WindowResult,
} from "@/platform/computer-use/index.ts";
import { type WindowFailureCode, windowRefusalCode } from "./failure.ts";
import { helperKey } from "./key-names.ts";
import type { CommandOutcome } from "./realtime-events.ts";

const position = z.union([
  z.strictObject({ absolute: z.int().nonnegative() }),
  z.strictObject({ relative: z.int() }),
]);
const mouseButton = z.enum(["left", "right", "middle"]);
/** The helper's scroll range per input; a longer scroll is sent in parts. */
const SCROLL_STEP = 1200;
/** The longest pause the service may ask for in one command. */
const MAX_PAUSE_MS = 10_000;
const NANOSECONDS_PER_SECOND = 1e9;

/** The client monotonic clock in seconds, as command results report it. */
export function monotonicSeconds(): number {
  return Number(process.hrtime.bigint()) / NANOSECONDS_PER_SECOND;
}

function scrollParts(delta: number): number[] {
  const parts: number[] = [];
  for (let rest = delta; rest !== 0; rest -= parts.at(-1) ?? 0)
    parts.push(Math.max(-SCROLL_STEP, Math.min(SCROLL_STEP, rest)));
  return parts;
}
const keyName = z.string().min(1).max(128);
const commands = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("computer.move"), x: position, y: position }),
  z.strictObject({
    type: z.literal("computer.click"),
    button: mouseButton.optional(),
  }),
  // Presses the button where the pointer is; the moves that follow drag, a release drops.
  z.strictObject({ type: z.literal("computer.drag"), button: mouseButton }),
  // Pixels at the pointer; a negative dy moves down the page.
  z.strictObject({ type: z.literal("computer.scroll"), dy: z.int(), dx: z.int() }),
  z.strictObject({ type: z.literal("computer.sleep"), ms: z.number().nonnegative() }),
  // An instant on the client monotonic clock, in seconds.
  z.strictObject({ type: z.literal("computer.wait"), timestamp: z.number().nonnegative() }),
  z.strictObject({ type: z.literal("computer.text"), text: z.string().min(1) }),
  // One of the two: a named key, or a character.
  z.strictObject({
    type: z.literal("computer.press"),
    key: keyName.optional(),
    character: z.string().min(1).max(8).optional(),
  }),
  z.strictObject({ type: z.literal("computer.hold"), key: keyName }),
  // A release without a key lets go of every key still held.
  z.strictObject({ type: z.literal("computer.release"), key: keyName.optional() }),
  z.strictObject({ type: z.literal("computer.hotkey"), name: keyName }),
  // Looking closer changes nothing locally: the service reads the video.
  z.looseObject({ type: z.literal("computer.inspect") }),
  // On-screen annotations are not drawn by this client, but their text is how the service
  // answers a request that only reads the screen.
  z.looseObject({ type: z.literal("computer.ink"), text: z.string().optional() }),
  z.looseObject({ type: z.literal("computer.hangup") }),
  // Marks the end of the service's turn; the task state says when the task itself is done.
  z.looseObject({ type: z.literal("computer.stop") }),
]);

/** The helper inputs that type `text`: each line typed, Return between lines. */
export function typingInputs(
  text: string,
): Array<{ action: "type"; text: string } | { action: "key"; key: string }> {
  return text
    .split("\n")
    .flatMap((line, index) => [
      ...(index > 0 ? [{ action: "key" as const, key: "return" }] : []),
      ...(line ? [{ action: "type" as const, text: line }] : []),
    ]);
}

/** What one command did: its reported outcome, whether an input reached the screen, and whether the session ends. */
export interface CommandStep {
  outcome: CommandOutcome;
  inputs: number;
  /** Text the service wrote on screen: its answer to the user, untrusted. */
  note?: string;
  end?: { failure?: WindowFailureCode };
}

const SUCCEEDED: CommandOutcome = { status: "succeeded" };
const INVALID: CommandOutcome = { status: "failed", code: "invalid_command" };
const TAKEN_OVER: CommandOutcome = { status: "interrupted", code: "user_input" };
const SESSION_ENDING: ReadonlySet<WindowFailureCode> = new Set([
  "screen_recording",
  "accessibility_permission",
  "capture_failed",
  "helper_unavailable",
  "access_denied",
  "unsupported_system",
]);

/** How a helper refusal is reported to the service, and whether it ends the session. */
export function refusalStep(error: unknown, inputs: number): CommandStep {
  if (!(error instanceof WindowRefusal))
    return { outcome: INVALID, inputs, end: { failure: "helper_unavailable" } };
  const code = windowRefusalCode(error.message);
  if (code === "paused") return { outcome: TAKEN_OVER, inputs };
  if (code === "cancelled") return { outcome: TAKEN_OVER, inputs, end: { failure: "cancelled" } };
  if (code === "screen_changed")
    return { outcome: { status: "skipped", code: "stale_context" }, inputs };
  if (SESSION_ENDING.has(code)) return { outcome: INVALID, inputs, end: { failure: code } };
  return { outcome: INVALID, inputs };
}

type HelperCall = (command: WindowCommand) => Promise<WindowResult>;

/**
 * Runs the service's commands on the live stream through the helper. Positions are stream
 * pixels; a click lands where the last move left the pointer. An unknown or malformed command
 * is refused, never interpreted.
 */
export function createCommandRunner(native: HelperCall) {
  let pointer: { x: number; y: number } | undefined;
  let takenOver = false;
  const held = new Set<string>();
  // The helper drags in one input, so a drag is sent when the button is released.
  let dragging: { x: number; y: number; button: z.infer<typeof mouseButton> } | undefined;

  async function pause(milliseconds: number): Promise<CommandStep> {
    await Bun.sleep(Math.min(Math.max(milliseconds, 0), MAX_PAUSE_MS));
    return { outcome: SUCCEEDED, inputs: 0 };
  }

  async function send(
    inputs: Array<Record<string, unknown>>,
    target: Record<string, unknown> = { stream: true },
  ): Promise<CommandStep> {
    const requested: unknown[] = inputs.map((input) => ({
      scope: "screen",
      ...target,
      ...input,
    }));
    const commands = requested.filter(isWindowCommand);
    if (commands.length !== requested.length) return { outcome: INVALID, inputs: 0 };
    let sent = 0;
    try {
      // A takeover pause ends once the service has decided again from the live picture.
      if (takenOver) await native({ scope: "screen", action: "resume" });
      takenOver = false;
      for (const command of commands) {
        await native(command);
        sent += 1;
      }
      return { outcome: SUCCEEDED, inputs: sent };
    } catch (error) {
      const step = refusalStep(error, sent);
      takenOver = step.outcome === TAKEN_OVER;
      return step;
    }
  }

  async function run(body: unknown): Promise<CommandStep> {
    const parsed = commands.safeParse(body);
    if (!parsed.success) return { outcome: INVALID, inputs: 0 };
    const command = parsed.data;
    switch (command.type) {
      case "computer.move": {
        const along = (axis: z.infer<typeof position>, from: number | undefined) =>
          "absolute" in axis
            ? axis.absolute
            : from === undefined
              ? undefined
              : from + axis.relative;
        const x = along(command.x, pointer?.x);
        const y = along(command.y, pointer?.y);
        if (x === undefined || y === undefined || x < 0 || y < 0)
          return { outcome: INVALID, inputs: 0 };
        const target = { x, y };
        if (dragging) {
          pointer = target;
          return { outcome: SUCCEEDED, inputs: 0 };
        }
        const step = await send([{ action: "move", ...target }]);
        // A refused move leaves no position a later click could trust.
        pointer = step.outcome.status === "succeeded" ? target : undefined;
        return step;
      }
      case "computer.click":
        if (!pointer) return { outcome: INVALID, inputs: 0 };
        return send([{ action: "click", ...pointer, button: command.button ?? "left" }]);
      case "computer.text":
        return send(typingInputs(command.text));
      case "computer.press": {
        const { key, character } = command;
        if (key !== undefined && character === undefined)
          return send([{ action: "key", key: helperKey(key) }]);
        if (character === undefined || key !== undefined) return { outcome: INVALID, inputs: 0 };
        // With a key held the character is a shortcut's key; alone it is typed text.
        return send([
          held.size
            ? { action: "key", key: character.toLowerCase() }
            : { action: "type", text: character },
        ]);
      }
      case "computer.hold": {
        const key = helperKey(command.key);
        const step = await send([{ action: "hold", key }]);
        if (step.outcome.status === "succeeded") held.add(key);
        return step;
      }
      case "computer.drag":
        if (!pointer) return { outcome: INVALID, inputs: 0 };
        dragging = { ...pointer, button: command.button };
        return { outcome: SUCCEEDED, inputs: 0 };
      case "computer.scroll": {
        if (!pointer || (command.dx === 0 && command.dy === 0))
          return { outcome: INVALID, inputs: 0 };
        const vertical = scrollParts(command.dy);
        const horizontal = scrollParts(command.dx);
        const at = pointer;
        return send(
          Array.from({ length: Math.max(vertical.length, horizontal.length) }, (_, part) => ({
            action: "scroll",
            ...at,
            deltaX: horizontal[part] ?? 0,
            deltaY: vertical[part] ?? 0,
          })),
        );
      }
      case "computer.sleep":
        return pause(command.ms);
      case "computer.wait":
        return pause((command.timestamp - monotonicSeconds()) * 1000);
      case "computer.release": {
        if (dragging && !command.key) {
          const { button, ...from } = dragging;
          dragging = undefined;
          if (!pointer || (pointer.x === from.x && pointer.y === from.y))
            return { outcome: INVALID, inputs: 0 };
          return send([{ action: "drag", ...from, endX: pointer.x, endY: pointer.y, button }]);
        }
        const keys = command.key ? [helperKey(command.key)] : [...held];
        if (!keys.length) return { outcome: SUCCEEDED, inputs: 0 };
        const step = await send(keys.map((key) => ({ action: "release", key })));
        for (const key of keys) held.delete(key);
        return step;
      }
      case "computer.hotkey":
        return send([{ action: "hotkey", name: command.name }], {});
      case "computer.hangup":
        return { outcome: SUCCEEDED, inputs: 0, end: {} };
      case "computer.ink":
        return command.text?.trim()
          ? { outcome: SUCCEEDED, inputs: 0, note: command.text.trim() }
          : { outcome: SUCCEEDED, inputs: 0 };
      default:
        return { outcome: SUCCEEDED, inputs: 0 };
    }
  }

  return { run };
}

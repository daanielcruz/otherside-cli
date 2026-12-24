import { z } from "zod";

const MAX_COMMAND_BYTES = 64 * 1024;
const MAX_IMAGE_SIDE = 1280;
const identity = { display: z.uint32().positive(), frame: z.string().regex(/^[0-9a-f]{64}$/) };
const fraction = z.number().min(0).max(1);
const pointer = z.strictObject({ x: fraction, y: fraction }).optional();
const dimension = z.int().positive().max(MAX_IMAGE_SIDE);
const coordinate = z.int().min(0).lt(MAX_IMAGE_SIDE);
const point = { x: coordinate, y: coordinate };
const delta = z.int().min(-1200).max(1200);
const scope = z.literal("screen");
const input = { scope, ...identity };
const button = z.enum(["left", "right", "middle"]).optional();
const held = { scope, action: z.literal(["hold", "release"]) };
const key = z.string().min(1).max(128);
const monitor = z.boolean().optional();
const typed = z
  .string()
  .min(1)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)
  .refine((text) => Array.from(text).length <= 2000);
// Live stream input: coordinates are pixels of the helper's own stream, no observation frame.
const live = { scope, stream: z.literal(true) };
const commandSchema = z
  .union([
    z.strictObject({ scope, action: z.literal("open"), target: z.string().min(1) }),
    z.strictObject({ scope, action: z.literal("hotkey"), name: key }),
    z.strictObject({
      scope,
      action: z.literal("inspect"),
      ...identity,
      ...point,
      width: dimension,
      height: dimension,
    }),
    z.strictObject({ ...held, key }),
    z.strictObject({ ...held, key, ...identity }),
    z.strictObject({ ...held, button: button.unwrap(), ...point, ...identity }),
    z.strictObject({ scope, action: z.literal("poll") }),
    z.strictObject({ scope, action: z.literal("begin") }),
    z.strictObject({
      scope,
      action: z.literal("status"),
      state: z.enum(["idle", "thinking", "working", "paused", "error"]),
    }),
    z.strictObject({
      scope,
      action: z.literal("observe"),
      display: identity.display.optional(),
      frame: identity.frame.optional(),
      waitMs: z.int().min(0).max(10000).optional(),
    }),
    z.strictObject({
      ...input,
      action: z.literal(["click", "double_click"]),
      ...point,
      button,
    }),
    z.strictObject({ ...input, action: z.literal("move"), ...point }),
    z.strictObject({
      ...input,
      action: z.literal("drag"),
      ...point,
      endX: coordinate,
      endY: coordinate,
      button,
    }),
    z.strictObject({
      ...input,
      action: z.literal("scroll"),
      ...point,
      deltaX: delta,
      deltaY: delta,
    }),
    z.strictObject({ ...input, action: z.literal("type"), text: typed }),
    z.strictObject({ ...input, action: z.literal("key"), key }),
    z.strictObject({
      scope,
      action: z.literal("stream"),
      pid: z.int().positive().optional(),
    }),
    z.strictObject({ scope, action: z.literal("stream_stop") }),
    z.strictObject({ scope, action: z.literal("resume") }),
    z.strictObject({ ...live, action: z.literal(["click", "double_click"]), ...point, button }),
    z.strictObject({ ...live, action: z.literal("move"), ...point }),
    z.strictObject({
      ...live,
      action: z.literal("drag"),
      ...point,
      endX: coordinate,
      endY: coordinate,
      button,
    }),
    z.strictObject({
      ...live,
      action: z.literal("scroll"),
      ...point,
      deltaX: delta,
      deltaY: delta,
    }),
    z.strictObject({ ...live, action: z.literal("type"), text: typed }),
    z.strictObject({ ...live, action: z.literal("key"), key }),
    z.strictObject({ ...live, action: held.action, key }),
  ])
  .refine((command) => {
    if (command.action === "inspect")
      return (
        command.x + command.width <= MAX_IMAGE_SIDE && command.y + command.height <= MAX_IMAGE_SIDE
      );
    if (command.action === "scroll") return command.deltaX !== 0 || command.deltaY !== 0;
    if (command.action === "drag") return command.x !== command.endX || command.y !== command.endY;
    return true;
  });
type WithFrameField<T> = T extends { frame?: string | undefined } ? T : T & { frame?: never };
export type WindowCommand = WithFrameField<z.infer<typeof commandSchema>>;

const snapshotSchema = z.strictObject({
  ...identity,
  monitor,
  excluded: z.int().positive().optional(),
  focus: z.strictObject({ role: z.string().max(128), label: z.string().max(400) }).optional(),
  selection: z.string().max(2400).optional(),
  width: dimension,
  height: dimension,
  jpeg: z.base64().startsWith("/9j/"),
  elements: z
    .string()
    .max(12 * 1024)
    .optional(),
  app: z
    .strictObject({ bundleId: z.string(), name: z.string(), pid: z.int32().nonnegative() })
    .transform(({ name }) => ({ name })),
});
const resultSchema = z.union([
  snapshotSchema,
  snapshotSchema.pick({ width: true, height: true, jpeg: true }),
  z.strictObject({
    stopped: z.boolean(),
    paused: z.boolean(),
    quietMs: z.int().nonnegative().optional(),
  }),
  z.strictObject({ monitor, unchanged: z.literal(true), frame: identity.frame }),
  z.strictObject({ acted: z.literal(true), pointer }),
  z.strictObject({ stream: z.strictObject({ width: dimension, height: dimension }) }),
]);
const errorSchema = z.strictObject({ error: z.string().min(1).max(1024) });
export type WindowSnapshot = z.infer<typeof snapshotSchema>;
export type WindowResult = z.infer<typeof resultSchema>;

/** Only fixed diagnostics from the trusted helper or the macOS version gate are public. */
export class WindowRefusal extends Error {}

/** Whether a value is a command the helper channel would send; encoding anything else fails. */
export function isWindowCommand(value: unknown): value is WindowCommand {
  return commandSchema.safeParse(value).success;
}

export function encodeCommand(command: WindowCommand): Uint8Array {
  const parsed = commandSchema.safeParse(command);
  if (!parsed.success) throw new Error("Invalid Computer Use command.");
  const line = Buffer.from(`${JSON.stringify(parsed.data)}\n`);
  if (line.length - 1 > MAX_COMMAND_BYTES) throw new Error("Window command exceeds 64 KiB.");
  return line;
}

export function decodeResult(output: Uint8Array, command: WindowCommand): WindowResult {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(output));
  } catch {
    throw new Error("Computer Use helper returned invalid JSON.");
  }
  const failure = errorSchema.safeParse(value);
  if (failure.success) {
    const message = Bun.stripANSI(failure.data.error)
      .replace(/\p{Cc}/gu, " ")
      .trim();
    if (!message) throw new Error("Computer Use helper failed.");
    throw new WindowRefusal(message);
  }
  const result = resultSchema.safeParse(value);
  if (!result.success || !matchesCommand(result.data, command)) {
    throw new Error("Invalid Computer Use helper response.");
  }
  return result.data;
}

/** Commands that never depend on a prior observation frame. */
export function isStreamCommand(command: WindowCommand): boolean {
  return (
    ("stream" in command && command.stream === true) ||
    command.action === "stream" ||
    command.action === "stream_stop" ||
    command.action === "resume"
  );
}

function matchesCommand(result: WindowResult, command: WindowCommand): boolean {
  if ("stream" in result) return command.action === "stream";
  if (command.action === "stream") return false;
  if ("jpeg" in result && !("display" in result)) return command.action === "inspect";
  if (command.action === "inspect") return false;
  if (command.action === "poll") return "stopped" in result;
  if ("stopped" in result) return false;
  if (
    command.action === "hotkey" ||
    command.action === "open" ||
    command.action === "status" ||
    command.action === "stream_stop" ||
    command.action === "resume" ||
    command.action === "begin"
  )
    return "acted" in result && !("pointer" in result);
  if (command.action !== "observe") return "acted" in result;
  if ("acted" in result) return false;
  if ("unchanged" in result) return command.frame === result.frame;
  return command.display === undefined || command.display === result.display;
}

import { z } from "zod";
import type { ScreenCommand } from "./screen-command.ts";
import { localVerdict } from "./screen-gate.ts";

const safetySchema = z.object({
  decision: z.enum(["allowed", "require_confirmation", "blocked"]),
  explanation: z.string().optional(),
});
export type Safety = z.infer<typeof safetySchema>;
const metadata = z.object({
  safety_decision: safetySchema.optional(),
  intent: z.string().optional(),
});
const coordinate = z.int().min(0).max(999);
const modifiers = new Set(["cmd", "ctrl", "alt", "shift"]);
const aliases = new Map(
  Object.entries({
    enter: "return",
    meta: "cmd",
    command: "cmd",
    control: "ctrl",
    option: "alt",
    backspace: "delete",
    arrowleft: "left",
    arrowright: "right",
    arrowup: "up",
    arrowdown: "down",
  }),
);

export class ActionRefusal extends Error {
  constructor(readonly reason: "unsupported-key" | "unsupported-action" | "invalid-arguments") {
    super(reason);
  }
}
function keyName(value: unknown) {
  const raw = z
    .string()
    .regex(/^[a-zA-Z0-9]+$/)
    .parse(value)
    .toLowerCase();
  const key = aliases.get(raw) ?? raw;
  if (
    modifiers.has(key) ||
    /^(?:[a-z0-9]|return|tab|space|delete|escape|left|right|up|down)$/.test(key)
  )
    return key;
  throw new ActionRefusal("unsupported-key");
}
function shortcut(values: unknown[]) {
  const keys = values.map(keyName);
  const last = keys.at(-1);
  if (
    !last ||
    modifiers.has(last) ||
    new Set(keys).size !== keys.length ||
    keys.slice(0, -1).some((key) => !modifiers.has(key))
  )
    throw new ActionRefusal("unsupported-key");
  return keys.join("+");
}
type Dimensions = { width: number; height: number };
type Call = { name: string; arguments: Record<string, unknown> };
function commands({ name, arguments: args }: Call, { width, height }: Dimensions): ScreenCommand[] {
  const x = (value: unknown) => Math.floor((coordinate.parse(value) * width) / 1000);
  const y = (value: unknown) => Math.floor((coordinate.parse(value) * height) / 1000);
  const point = () => ({ x: x(args.x), y: y(args.y) });
  switch (name) {
    case "click":
    case "triple_click":
    case "middle_click":
    case "right_click": {
      let button: "left" | "middle" | "right" = "left";
      if (name === "middle_click") button = "middle";
      if (name === "right_click") button = "right";
      return [{ kind: "click", button, count: name === "triple_click" ? 3 : 1, ...point() }];
    }
    case "double_click":
      return [{ kind: "double", ...point() }];
    case "move":
      return [{ kind: "move", ...point() }];
    case "mouse_down":
    case "mouse_up":
      return [
        { kind: "move", ...point() },
        name === "mouse_down" ? { kind: "hold", button: "left" } : { kind: "release", mouse: true },
      ];
    case "drag_and_drop":
      return [
        {
          kind: "drag",
          x1: x(args.start_x),
          y1: y(args.start_y),
          x2: x(args.end_x),
          y2: y(args.end_y),
        },
      ];
    case "type": {
      const text = z
        .string()
        .min(1)
        .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)
        .parse(args.text);
      if (Array.from(text).length > 2000) throw new ActionRefusal("invalid-arguments");
      const sequence: ScreenCommand[] = [{ kind: "type", text }];
      if (z.boolean().optional().parse(args.press_enter))
        sequence.push({ kind: "press", key: "return" });
      return sequence;
    }
    case "wait":
      return [{ kind: "wait", ms: z.int().min(0).max(10).default(1).parse(args.seconds) * 1000 }];
    case "take_screenshot":
      return [{ kind: "wait", ms: 0 }];
    case "press_key":
      return [{ kind: "press", key: shortcut([args.key]) }];
    case "hotkey":
      return [{ kind: "press", key: shortcut(z.array(z.string()).min(2).parse(args.keys)) }];
    case "key_down":
    case "key_up":
      return [{ kind: name === "key_down" ? "hold" : "release", key: keyName(args.key) }];
    case "scroll": {
      const magnitude = coordinate.positive().default(300).parse(args.magnitude_in_pixels);
      const direction = z.enum(["left", "right", "up", "down"]).parse(args.direction);
      const [dx, dy] = (
        {
          left: [-magnitude, 0],
          right: [magnitude, 0],
          up: [0, -magnitude],
          down: [0, magnitude],
        } as const
      )[direction];
      return [{ kind: "scroll", ...point(), dx, dy }];
    }
    case "open": {
      const target = z.string().parse(args.target);
      const command = { kind: "open", target } as const;
      if (/^mailto:/i.test(target) || localVerdict(command).verdict === "refuse")
        throw new ActionRefusal("invalid-arguments");
      return [command];
    }
    default:
      throw new ActionRefusal("unsupported-action");
  }
}
export function translateGoogleAction(call: Call, frame: Dimensions) {
  try {
    const { intent, safety_decision: safety } = metadata.parse(call.arguments);
    const dimension = z.int().positive();
    dimension.parse(frame.width);
    dimension.parse(frame.height);
    return {
      commands: commands(call, frame),
      safety,
      intent: intent
        ?.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
        .trim()
        .slice(0, 160),
    };
  } catch (error) {
    if (error instanceof z.ZodError) throw new ActionRefusal("invalid-arguments");
    throw error;
  }
}

import { helperKey } from "./key-names.ts";

type Button = "left" | "right" | "middle";
export type Point = { x: number; y: number };

export const hotkeys = [
  "spotlight",
  "spotlight_window",
  "mission_control",
  "application_windows",
  "show_desktop",
  "focus_menu_bar",
  "focus_dock",
  "focus_next_window",
  "focus_application_window",
  "next_input_source",
  "previous_input_source",
  "screenshot",
  "screenshot_region",
  "screenshot_to_clipboard",
  "screenshot_region_to_clipboard",
  "space_left",
  "space_right",
  "zoom_in",
  "zoom_out",
  "look_up_word",
] as const;
type Position = Point | { current: true };
export type ScreenCommand =
  | ({ kind: "move" } & (Point | { dx: number; dy: number }))
  | ({ kind: "double" } & Position)
  | ({ kind: "inspect"; width: number; height: number } & Point)
  | { kind: "hotkey"; name: (typeof hotkeys)[number] }
  | ({ kind: "click"; button: Button; count: number } & Position)
  | { kind: "drag"; x1: number; y1: number; x2: number; y2: number }
  | ({ kind: "scroll"; dx: number; dy: number } & Position)
  | { kind: "type" | "fill" | "confirm" | "stop" | "say" | "done"; text: string }
  | { kind: "open"; target: string }
  | { kind: "press"; key: string }
  | { kind: "hold" | "release"; key: string }
  | { kind: "hold"; button: Button }
  | { kind: "release"; mouse: true }
  | { kind: "wait"; ms: number }
  | { kind: "invalid"; reason: string };

function button(value: string | undefined): value is Button {
  return value === "left" || value === "right" || value === "middle";
}

function integer(token = "", min = 0, max = Number.MAX_SAFE_INTEGER) {
  const value = Number(token);
  return /^-?\d+$/.test(token) && Number.isSafeInteger(value) && value >= min && value <= max
    ? value
    : Number.NaN;
}

function quoted(value: string): string | undefined {
  if (!/^"(?:[^"\\\r\n]|\\["\\nt])*"$/.test(value)) return;
  return value
    .slice(1, -1)
    .replace(/\\(["\\nt])/g, (_, char: string) =>
      char === "n" ? "\n" : char === "t" ? "\t" : char,
    );
}

function ignored(line: string) {
  return !line || /^(?:`{3,}|~{3,})\s*[\w+-]*$/.test(line);
}

export function parseScreenCommand(line: string): ScreenCommand {
  const input = line.trim().replace(/^(?:[-*]|\d+\.)\s+/, "");
  const verb = input.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  const rest = input.slice(verb.length).trimStart();
  const kind = verb === "text" ? "type" : verb;
  const invalid = { kind: "invalid", reason: "Unknown command or invalid arguments" } as const;
  if (/[\r\n]/.test(input)) return invalid;
  switch (kind) {
    case "hotkey": {
      const name = hotkeys.find((name) => name === rest);
      return name ? { kind, name } : invalid;
    }
    case "fill":
    case "stop":
    case "confirm":
    case "type":
    case "open":
    case "say":
    case "done": {
      const text = quoted(rest);
      if (text === undefined) return invalid;
      if (kind === "open") return { kind, target: text };
      if (kind === "fill" && (!text || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text))) return invalid;
      if ((kind === "confirm" || kind === "stop") && !text.trim()) return invalid;
      if (kind === "type") {
        if (/\p{Cc}/u.test(text.replace(/[\n\t]/g, "")) || Buffer.byteLength(text) > 64 * 1024)
          return invalid;
      } else if (Array.from(text).length > 2000) return invalid;
      return { kind, text };
    }
    case "press":
      return /^[\w.-]+(?:\+[\w.-]+)*$/.test(rest) ? { kind, key: helperKey(rest) } : invalid;
    case "hold":
    case "release": {
      const key = rest.toLowerCase();
      if (key === "mouse")
        return kind === "hold" ? { kind, button: "left" } : { kind, mouse: true };
      const [device, name, extra] = key.split(/\s+/);
      if (kind === "hold" && device === "mouse" && button(name) && !extra)
        return { kind, button: name };
      return /^[\w.-]+$/.test(key) ? { kind, key: helperKey(key) } : invalid;
    }
    case "sleep":
    case "wait": {
      if (kind === "sleep" && !rest) return { kind: "wait", ms: 250 };
      const ms = integer(rest, 0, 10000);
      return Number.isFinite(ms) ? { kind: "wait", ms } : invalid;
    }
  }
  const args = rest ? rest.split(/\s+/) : [];
  if (kind === "move") {
    const match = /^(?:(\d+)(?:,|\s+)(\d+)|([+-]\d+),([+-]\d+))$/.exec(rest);
    if (!match) return invalid;
    const [, x, y, dx, dy] = match;
    if (![Number(x ?? dx), Number(y ?? dy)].every(Number.isSafeInteger)) return invalid;
    return x === undefined
      ? { kind, dx: Number(dx), dy: Number(dy) }
      : { kind, x: Number(x), y: Number(y) };
  }
  if (kind === "scroll" && args.length === 1) {
    const [vertical, horizontal = "0", extra] = rest.split(",");
    const dx = integer(horizontal, -1200, 1200),
      dy = integer(vertical, -1200, 1200);
    if (extra !== undefined || ![dx, dy].every(Number.isFinite) || (!dx && !dy)) return invalid;
    return { kind, current: true, dx, dy };
  }
  const x = integer(args[0]);
  const y = integer(args[1]);
  const positioned = Number.isFinite(x) && Number.isFinite(y);
  if (kind === "double" && !rest) return { kind, current: true };
  if (kind === "click") {
    const options = args.slice(positioned ? 2 : 0);
    const mouse = button(options[0]) ? options[0] : "left";
    const index = button(options[0]) ? 1 : 0;
    const repeat = options[index] ?? "x1";
    if (options.length > index + 1 || !/^x[123]$/.test(repeat)) return invalid;
    return {
      kind,
      ...(positioned ? { x, y } : { current: true as const }),
      button: mouse,
      count: Number(repeat[1]),
    };
  }
  if (!positioned) return invalid;
  if (kind === "double" && args.length === 2) return { kind, x, y };
  if (args.length !== 4) return invalid;
  if (kind === "inspect") {
    const width = integer(args[2], 1),
      height = integer(args[3], 1);
    return Number.isFinite(width) && Number.isFinite(height)
      ? { kind, x, y, width, height }
      : invalid;
  }
  if (kind === "drag") {
    const x2 = integer(args[2]);
    const y2 = integer(args[3]);
    if (Number.isFinite(x2) && Number.isFinite(y2)) return { kind, x1: x, y1: y, x2, y2 };
  }
  if (kind === "scroll") {
    const dx = integer(args[2], -1200, 1200);
    const dy = integer(args[3], -1200, 1200);
    if (Number.isFinite(dx) && Number.isFinite(dy)) return { kind, x, y, dx, dy };
  }
  return invalid;
}

export function createCommandStream() {
  let pending = "";
  let finished = false;
  function push(chunk: string): ScreenCommand[] {
    if (finished) return [];
    const lines = (pending + chunk).split("\n");
    pending = lines.pop() ?? "";
    const commands: ScreenCommand[] = [];
    for (const line of lines) {
      if (ignored(line.trim())) continue;
      const command = parseScreenCommand(line);
      commands.push(command);
      if (command.kind === "done" || command.kind === "inspect" || command.kind === "stop") {
        finished = true;
        pending = "";
        break;
      }
    }
    return commands;
  }
  return {
    push,
    end(): ScreenCommand[] {
      const commands = push("\n");
      finished = true;
      return commands;
    },
  };
}

export function withinFrame(command: ScreenCommand, width: number, height: number): boolean {
  const inside = (x: number, y: number) => x >= 0 && x < width && y >= 0 && y < height;
  if (command.kind === "drag")
    return inside(command.x1, command.y1) && inside(command.x2, command.y2);
  if (command.kind === "inspect")
    return (
      inside(command.x, command.y) &&
      command.x + command.width <= width &&
      command.y + command.height <= height
    );
  if ("current" in command || (command.kind === "move" && "dx" in command)) return false;
  if ("x" in command) return inside(command.x, command.y);
  return command.kind !== "invalid";
}

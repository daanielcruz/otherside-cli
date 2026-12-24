import type { SlashKind } from "@/commands/index.ts";
import { lookup as slashLookup } from "@/commands/index.ts";

const IMMEDIATE_SLASH_KINDS = new Set<SlashKind>(["panel", "auth"]);
// Commands that mutate broker/session state and must reach handleSlash mid-turn
// (never deferred behind the queued-input drain). `goal` pushes
// its meta message onto the running turn's injection queue; `fast`/`effort`/
// `model` re-read broker state on the next request, so applying immediately is
// safe and matches the behavior of the same change via /config. Ultracode is
// reached via `/effort ultracode` (the `effort` entry covers it). `clear` is
// intentionally NOT here: it must queue to avoid miss-send. `voice` starts or
// ends a call beside the turn: a call needs no idle session, so it never waits.
// `code` and `open` hand a folder to another application and touch nothing the
// turn reads.
const IMMEDIATE_SLASH_NAMES = new Set([
  "exit",
  "quit",
  "btw",
  "sidequest",
  "fork",
  "computer-use",
  "goal",
  "fast",
  "effort",
  "model",
  "voice",
  "code",
  "open",
]);

export function isImmediateSlash(rawText: string): boolean {
  const text = rawText.trim();
  if (!text.startsWith("/")) return false;
  const name = text.slice(1).trim().split(/\s+/)[0] ?? "";
  if (name === "") return false;
  const cmd = slashLookup(name);
  if (!cmd) return false;
  return IMMEDIATE_SLASH_KINDS.has(cmd.kind) || IMMEDIATE_SLASH_NAMES.has(cmd.name);
}

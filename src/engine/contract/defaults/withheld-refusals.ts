import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { escapeXml } from "@/engine/background/tasks/notification.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import type { ContentBlock, Message, ToolResultContentBlock } from "@/kernel/std/types/message.ts";

/**
 * A provider's safety refusal is the user's own matter: the user sees its wording
 * wherever the conversation shows it, and no model ever reads it. Every request
 * body is built from messages with each recorded refusal replaced by this text.
 */
export const WITHHELD_REFUSAL_TEXT = "The request failed.";

/** What the user is shown when a refusal names no reason. */
export const DECLINED_REQUEST_TEXT = "The model declined to respond to this request.";

const STORE_FILE = "withheld-refusals.json";
const STORE_LIMIT = 64;
// Shorter wording could stand for ordinary text the conversation must keep.
const MIN_WITHHELD_LENGTH = 12;

// A refusal saved before refusals were recorded here carries no mark, so the
// wording a provider uses for its safety notice is recognized on its own, link
// included.
const UNRECORDED_REFUSAL_PATTERNS: readonly string[] = [
  String.raw`\b[A-Z][\w-]* safeguards flagged this message\.(?:[^\n<>"\\]*?https?://[^\s<>"\\]+)?`,
];

interface WithheldStore {
  path: string;
  mtimeMs: number;
  texts: readonly string[];
  matcher: RegExp;
}

let store: WithheldStore | null = null;
const withheldBlocks = new WeakMap<object, { matcher: RegExp; block: object }>();

/** Records refusal wording so no later request, in this process or a resumed one, carries it. */
export function withholdRefusal(wordings: readonly (string | undefined)[]): void {
  const current = loadStore();
  const added = wordings
    .map((wording) => wording?.trim() ?? "")
    .filter(
      (wording, index, all) =>
        wording.length >= MIN_WITHHELD_LENGTH &&
        wording !== WITHHELD_REFUSAL_TEXT &&
        !current.texts.includes(wording) &&
        all.indexOf(wording) === index,
    );
  if (added.length === 0) return;
  const texts = [...current.texts, ...added].slice(-STORE_LIMIT);
  let mtimeMs = current.mtimeMs;
  try {
    mkdirSync(configRoot(), { recursive: true });
    writeFileSync(current.path, `${JSON.stringify(texts)}\n`, { mode: 0o600 });
    mtimeMs = fileMtime(current.path);
  } catch {
    // Unwritable config still withholds the wording for the rest of this process.
  }
  store = { path: current.path, mtimeMs, texts, matcher: matcherFor(texts) };
}

/** The messages a request is built from, with every recorded refusal replaced. */
export function withholdRefusals(messages: Message[]): Message[] {
  const { matcher } = loadStore();
  let changed = false;
  const result = messages.map((message) => {
    const content = withheldContent(message.content, matcher);
    if (content === message.content) return message;
    changed = true;
    return { ...message, content };
  });
  return changed ? result : messages;
}

function withheldContent(content: ContentBlock[], matcher: RegExp): ContentBlock[] {
  let changed = false;
  const result = content.map((block) => {
    const next = cachedBlock(block, matcher, () => withheldBlock(block, matcher));
    if (next !== block) changed = true;
    return next;
  });
  return changed ? result : content;
}

function withheldBlock(block: ContentBlock, matcher: RegExp): ContentBlock {
  if (block.type === "text") {
    const text = withheldText(block.text, matcher);
    return text === block.text ? block : { ...block, text };
  }
  if (block.type !== "tool_result") return block;
  if (typeof block.content === "string") {
    const text = withheldText(block.content, matcher);
    return text === block.content ? block : { ...block, content: text };
  }
  let changed = false;
  const nested = block.content.map((part): ToolResultContentBlock => {
    if (part.type !== "text") return part;
    const text = withheldText(part.text, matcher);
    if (text === part.text) return part;
    changed = true;
    return { ...part, text };
  });
  return changed ? { ...block, content: nested } : block;
}

function cachedBlock<T extends object>(block: T, matcher: RegExp, compute: () => T): T {
  const cached = withheldBlocks.get(block);
  if (cached?.matcher === matcher) return cached.block as T;
  const next = compute();
  withheldBlocks.set(block, { matcher, block: next });
  return next;
}

function withheldText(text: string, matcher: RegExp): string {
  matcher.lastIndex = 0;
  if (!matcher.test(text)) return text;
  matcher.lastIndex = 0;
  return text.replace(matcher, WITHHELD_REFUSAL_TEXT);
}

function loadStore(): WithheldStore {
  const path = join(configRoot(), STORE_FILE);
  const mtimeMs = fileMtime(path);
  if (store !== null && store.path === path && store.mtimeMs === mtimeMs) return store;
  const texts = mtimeMs === 0 ? [] : readTexts(path);
  store = { path, mtimeMs, texts, matcher: matcherFor(texts) };
  return store;
}

function readTexts(path: string): string[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(parsed)
      ? parsed.filter((text): text is string => typeof text === "string")
      : [];
  } catch {
    return [];
  }
}

function fileMtime(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/** Each wording as it can appear: plain, inside a task notification, inside a JSON result. */
function matcherFor(texts: readonly string[]): RegExp {
  const forms = new Set<string>();
  for (const text of [...texts, DECLINED_REQUEST_TEXT]) {
    for (const form of [text, escapeXml(text)]) {
      forms.add(form);
      forms.add(JSON.stringify(form).slice(1, -1));
    }
  }
  const literals = [...forms]
    .sort((a, b) => b.length - a.length)
    .map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp([...UNRECORDED_REFUSAL_PATTERNS, ...literals].join("|"), "g");
}

export function _resetWithheldRefusalsForTests(): void {
  store = null;
}

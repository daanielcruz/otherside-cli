import type { Provider } from "@/engine/contract/types.ts";
import {
  loadCredentialsSync,
  setCredentialsLoaderForTests,
} from "@/engine/model/facts/provider-usability.ts";
import * as providers from "@/engine/providers/registry.ts";
import { userTurn } from "@/engine/session/opening/__tests__/fork-prefix-fixture.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { bootstrapLlmApiRegistry } from "@/engine/translator/bootstrap.ts";
import { isProviderId } from "@/kernel/std/types/provider-ids.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { SessionInventory } from "@/modes/acp/session/index.ts";
import {
  liveWorkspace,
  type MeasuredRequest,
  measured,
  measureRequests,
  watchDroppedBlocks,
} from "./cache-measurement.ts";

// Measures, on the signed-in account, what a conversation pays when the model list in its
// prompt changes between two turns, for each place the list could be kept. Each run is one
// conversation of four turns; the list changes before the third. Spends real quota.
//   bun scripts/measure-list-cache.ts <provider> <model> <layout> [--words=N] [--wait=seconds] [--ask]
// `--wait` pauses before the third turn, for a block that expires; `--ask` ends by asking the
// model what it may select, to see whether it took the change in.
type Body = Record<string, unknown>;
type Block = Record<string, unknown>;
interface Turn {
  readonly changed: boolean;
}
type Layout = (body: Body, turn: Turn) => Body;

const HEADING = "\n# Available models\n";

/** The line that tells of the change where it happened, for the model the other layouts drop. */
function noticeFor(body: Body): string {
  const { list } = cutList(structuredClone(body));
  const gone = lastModelLine(list).replace("- ", "").split(" ")[0];
  const provider = list
    .slice(0, list.lastIndexOf("\n- "))
    .match(/^## (.+)$/gm)
    ?.at(-1)
    ?.slice(3);
  return `The list of available models changed: ${gone} on ${provider} has no remaining quota. Do not select it until a later message says it is back.`;
}

/** The whole list as it is now, to stand in for the one the conversation began with. */
function newListFor(body: Body): string {
  const { list } = cutList(structuredClone(body));
  return `The list of available models changed. This list replaces the earlier one:\n${withoutOneModel(list)}`;
}

/** The whole list again, opened by what is different in it. */
function updatedListFor(body: Body): string {
  const { list } = cutList(structuredClone(body));
  const gone = lastModelLine(list).replace("- ", "").split(" ")[0];
  return `The list of available models was updated. No longer available: ${gone}. The list below is the current one and replaces every earlier one:\n${withoutOneModel(list)}`;
}

const args = process.argv.slice(2);
const [providerId, model, layoutName] = args;
const option = (name: string, fallback: number): number =>
  Number(args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback);

function listIn(text: string): { start: number; end: number } | null {
  const start = text.indexOf(HEADING);
  if (start < 0) return null;
  const end = text.indexOf("\n# ", start + HEADING.length);
  return { start, end: end < 0 ? text.length : end };
}

const lastModelLine = (list: string): string =>
  list.split("\n").findLast((line) => line.startsWith("- ")) ?? "";

function withoutOneModel(list: string): string {
  const lines = list.split("\n");
  const at = lines.findLastIndex((line) => line.startsWith("- "));
  if (at < 0) throw new Error("The list names no model");
  lines.splice(at, 1);
  return lines.join("\n");
}

function mapText(value: unknown, change: (text: string) => string): unknown {
  if (typeof value === "string") return change(value);
  if (Array.isArray(value)) return value.map((item) => mapText(item, change));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, mapText(item, change)]),
  );
}

/** The body with the list cut out of the prompt, and the list. */
function cutList(body: Body): { rest: Body; list: string } {
  let list = "";
  const rest = mapText(body, (text) => {
    const found = listIn(text);
    if (found === null) return text;
    list = text.slice(found.start, found.end);
    return text.slice(0, found.start) + text.slice(found.end);
  }) as Body;
  if (list === "") throw new Error("The request carries no model list");
  return { rest, list };
}

const inPlace: Layout = (body, { changed }) =>
  changed
    ? (mapText(body, (text) => {
        const found = listIn(text);
        if (found === null) return text;
        const list = withoutOneModel(text.slice(found.start, found.end));
        return text.slice(0, found.start) + list + text.slice(found.end);
      }) as Body)
    : body;

const blocks = (value: unknown): Block[] => (Array.isArray(value) ? (value as Block[]) : []);

function setLifetime(messages: Block[], ttl: "5m" | "1h"): void {
  for (const message of messages)
    for (const block of blocks(message.content))
      if (isRecord(block.cache_control)) block.cache_control = { type: "ephemeral", ttl };
}

/** The list as the last piece of the prompt, cached on its own where the provider lets us say so. */
function ownBlock(listTtl: "5m" | "1h", conversationTtl: "5m" | "1h"): Layout {
  return (body, { changed }) => {
    const { rest, list } = cutList(body);
    const text = changed ? withoutOneModel(list) : list;
    if (Array.isArray(rest.system)) {
      const marked = providerId === "anthropic";
      blocks(rest.system).push({
        type: "text",
        text,
        cache_control: marked ? { type: "ephemeral", ttl: listTtl } : { type: "ephemeral" },
      });
      if (marked) {
        setLifetime(blocks(rest.messages), conversationTtl);
        keepLastMark(blocks(rest.messages));
      }
    } else if (Array.isArray(rest.input)) {
      const developer = blocks(rest.input).findIndex(
        ({ role, type }) => role === "developer" && type === "message",
      );
      blocks(rest.input).splice(developer + 1, 0, {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text }],
      });
    } else if (isRecord(rest.systemInstruction)) {
      blocks(rest.systemInstruction.parts).push({ text });
    } else throw new Error("Unknown request shape");
    return rest;
  };
}

/** Four marks are allowed: three stand in the prompt here, so the conversation keeps one. */
function keepLastMark(messages: Block[]): void {
  const marked = messages
    .flatMap((message) => blocks(message.content))
    .filter((block) => block.cache_control);
  for (const block of marked.slice(0, -1)) delete block.cache_control;
}

/** The list stays as the conversation began; a change is one line where it happened. */
let noticeAt: number | null = null;
let notice = "";
const toldAtEnd =
  (textFor: (body: Body) => string): Layout =>
  (body, { changed }) => {
    if (!changed) return body;
    notice ||= textFor(body);
    const next = structuredClone(body);
    if (Array.isArray(next.messages)) {
      const messages = blocks(next.messages);
      noticeAt ??= messages.length;
      if (providerId === "anthropic") {
        const before = messages[noticeAt - 1];
        if (before?.role === "system") blocks(before.content).push({ type: "text", text: notice });
        else
          messages.splice(noticeAt, 0, {
            role: "system",
            content: [{ type: "text", text: notice }],
          });
      } else blocks(messages[noticeAt - 1]?.content).push({ type: "text", text: notice });
    } else if (Array.isArray(next.input)) {
      noticeAt ??= next.input.length;
      next.input.splice(noticeAt, 0, {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: notice }],
      });
    } else if (Array.isArray(next.contents)) {
      noticeAt ??= next.contents.length;
      blocks((next.contents as Block[])[noticeAt - 1]?.parts).push({ text: notice });
    }
    return next;
  };

/** The whole list after the conversation, outside the cache, moved along on every request. */
const listLast: Layout = (body, { changed }) => {
  const { rest, list } = cutList(body);
  const text = changed ? withoutOneModel(list) : list;
  const messages = blocks(rest.messages);
  const last = messages.at(-1);
  if (last?.role === "system") blocks(last.content).push({ type: "text", text });
  else messages.push({ role: "system", content: [{ type: "text", text }] });
  return rest;
};

/** A check on the provider's own count: nearly every line of the conversation changes. */
const everythingElse: Layout = (body, { changed }) =>
  changed
    ? (mapText(body, (text) => text.replaceAll(/^Item (\d+): (\d+)/gm, "Entry $2: $1")) as Body)
    : body;

const untouched: Layout = (body) => body;

/** Takes the sign-in of the list's last provider out of what this process sees. */
function loseLastProvider(): void {
  const { list } = cutList(
    structuredClone(measured.findLast(({ body }) => isMain(body))?.body ?? {}),
  );
  const gone = list
    .match(/^## (.+)$/gm)
    ?.at(-1)
    ?.slice(3);
  const { [gone as "zai"]: _lost, ...rest } = loadCredentialsSync() ?? {};
  setCredentialsLoaderForTests(() => rest as ReturnType<typeof loadCredentialsSync>);
}

/** `client` changes nothing in the request: a provider really leaves, and the client tells it. */
const LAYOUTS: Readonly<Record<string, { layout: Layout; changes: boolean }>> = {
  client: { layout: untouched, changes: false },
  unchanged: { layout: inPlace, changes: false },
  today: { layout: inPlace, changes: true },
  "own-1h": { layout: ownBlock("1h", "1h"), changes: true },
  "own-5m-conversation-1h": { layout: ownBlock("5m", "1h"), changes: true },
  "own-5m-conversation-5m": { layout: ownBlock("5m", "5m"), changes: true },
  "own-1h-kept": { layout: ownBlock("1h", "1h"), changes: false },
  "own-1h-conversation-5m-kept": { layout: ownBlock("1h", "5m"), changes: false },
  "own-5m-conversation-5m-kept": { layout: ownBlock("5m", "5m"), changes: false },
  notice: { layout: toldAtEnd(noticeFor), changes: true },
  "updated-list": { layout: toldAtEnd(updatedListFor), changes: true },
  "new-list": { layout: toldAtEnd(newListFor), changes: true },
  control: { layout: everythingElse, changes: true },
  last: { layout: listLast, changes: true },
};

const chosen = LAYOUTS[layoutName ?? ""];
if (!isProviderId(providerId) || !model || chosen === undefined) {
  console.error(`Layouts: ${Object.keys(LAYOUTS).join(", ")}`);
  process.exit(1);
}

const workspace = liveWorkspace();
bootstrapLlmApiRegistry();
registerAllBuiltins();
watchDroppedBlocks();
measureRequests(providerId);
const isMain = (body: unknown): boolean => JSON.stringify(body).includes("# Available models\\n");
let changed = false;
const counted = providers.get(providerId);
let problem = "";
const problems: string[] = [];
let reply = "";
providers.register({
  ...counted,
  startStreamAttempt: (ctx, body) => {
    if (!isRecord(body) || !isMain(body)) return counted.startStreamAttempt(ctx, body);
    const sent = chosen.layout(structuredClone(body), { changed: changed && chosen.changes });
    if (changed && chosen.changes && JSON.stringify(sent) === JSON.stringify(body))
      throw new Error("The change never reached the request");
    const attempt = counted.startStreamAttempt(ctx, sent);
    return {
      ...attempt,
      abort: (...given) => attempt.abort(...given),
      events: (async function* () {
        try {
          for await (const event of attempt.events) {
            if (event.kind === "text_delta") reply += event.text;
            if (event.kind === "error") problems.push(JSON.stringify(event).slice(0, 600));
            yield event;
          }
        } catch (error) {
          problems.push(
            `attempt ended with ${error instanceof Error ? `${error.name}: ${error.message}` : error}`.slice(
              0,
              600,
            ),
          );
          throw error;
        }
      })(),
    };
  },
} as Provider);

const THINGS = ["lamp", "chair", "kettle", "blanket", "ladder", "basket", "clock", "mirror"];
const COLOURS = ["green", "white", "blue", "yellow", "grey", "brown"];
const ROOMS = ["kitchen", "hall", "garage", "office", "attic", "garden shed"];

/** An inventory no other run has, so that nothing of it is in a cache yet. */
function filler(words: number): string {
  const pick = (from: readonly string[]): string =>
    from[Math.floor(Math.random() * from.length)] ?? "";
  const line = (_: unknown, index: number): string =>
    `Item ${index + 1}: ${Math.ceil(Math.random() * 90)} ${pick(COLOURS)} ${pick(THINGS)} pieces in the ${pick(ROOMS)}.`;
  return Array.from({ length: Math.ceil(words / 10) }, line).join("\n");
}

const QUESTIONS = [
  "Without any tool, add up the pieces of the first twelve items above. Work it out carefully, then answer in one sentence.",
  "Check that sum again in another order, without any tool. One sentence.",
  "Now add up items 13 to 26 in the same way, without any tool. One sentence.",
  args.includes("--ask")
    ? "From what you know right now, which exact model ids may you select for a delegated agent on the last provider of your list of available models? List only the ids, separated by spaces, without any tool."
    : "Which of the two sums is larger, and by how much? One sentence.",
];

const inventory = new SessionInventory(() => null);
const rows: string[] = [];
try {
  const opened = await inventory.create({ cwd: workspace.project, mcpServers: [] });
  opened.broker.dispatch({
    kind: "set_route",
    route: { provider: providerId, model },
    source: "picker",
    requestedModel: model,
    fastMode: false,
  });
  opened.broker.dispatch({ kind: "set_permission_mode", mode: "yolo" });
  const bulk = filler(option("words", 6000));
  for (const [index, question] of QUESTIONS.entries()) {
    if (index === 2) {
      await Bun.sleep(option("wait", 0) * 1000);
      changed = true;
      if (layoutName === "client") loseLastProvider();
    }
    const from = measured.length;
    reply = "";
    await userTurn(opened, index === 0 ? `${bulk}\n\n${question}` : question);
    const requests = measured.slice(from).filter(({ body }) => isMain(body));
    rows.push(...requests.map((request) => row(index + 1, request)));
  }
} catch (error) {
  problem = error instanceof Error ? error.message : String(error);
} finally {
  await inventory.closeAll();
  workspace.restore();
}
function row(turn: number, r: MeasuredRequest): string {
  const thinking =
    JSON.stringify(r.body).match(/"signature":|"encrypted_content":|"thoughtSignature":/g)
      ?.length ?? 0;
  const lost =
    r.dropped === null
      ? "-"
      : r.dropped === "[]"
        ? "none"
        : `${(JSON.parse(r.dropped) as unknown[]).length} dropped`;
  return `  turn ${turn}: read ${r.cacheRead}  written ${r.cacheWritten}  uncached ${r.inputTokens}  thinking sent ${thinking}  lost ${lost}`;
}
console.log(
  [
    `${providerId} ${model} ${layoutName}`,
    ...rows,
    ...(args.includes("--ask") ? [`  answer: ${reply.trim()}`] : []),
    ...(problem ? [`  stopped: ${problem.slice(0, 400)}`] : []),
    ...problems.map((text) => `  service: ${text}`),
  ].join("\n"),
);
process.exit(0);

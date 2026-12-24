import { requestNoThinking } from "@/engine/providers/_shared/thinking-off.ts";
import { groupByApiRound } from "@/engine/session/compact/grouping.ts";
import { countGroupTokens } from "@/engine/session/compact/peel.ts";
import { estimateConversationTokens } from "@/engine/session/compact/token-count.ts";
import { clipWithCount } from "@/kernel/std/text/text.ts";
import { type Message, toolResultText } from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";

export const EVALUATOR_TRANSCRIPT_RATIO = 0.5;
export const EVALUATOR_MAX_TRANSCRIPT_TOKENS = 100_000;

const CHARS_PER_TEXT_TOKEN = 4;
const SECTION_SEPARATOR = "\n\n";
const TRUNCATED_SECTION_PREFIX = "...[truncated]...\n";

function omissionNotice(summary: string): Message {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `[${summary} Evaluate the condition against the recent transcript below; if the required evidence may be in the omitted prefix, return {"ok": false, "reason": "insufficient evidence in transcript"}.]`,
      },
    ],
  };
}

function buildOmissionNoticeMessage(droppedMessages: number): Message {
  return omissionNotice(
    `Earlier conversation truncated to fit the hook evaluator's context window — ${droppedMessages} earlier messages omitted.`,
  );
}

function buildOversizedRoundNoticeMessage(droppedMessages: number): Message {
  return omissionNotice(
    `Earlier conversation and oversized final round truncated to fit the hook evaluator's context window — ${droppedMessages} earlier messages omitted and final round excerpted below.`,
  );
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function sliceTailUnicodeSafe(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length === 0) return "";
  let start = Math.max(0, text.length - maxChars);
  let end = text.length;
  if (start < end && isLowSurrogate(text.charCodeAt(start))) {
    start += 1;
  }
  if (end > start && isHighSurrogate(text.charCodeAt(end - 1))) {
    end -= 1;
  }
  return start < end ? text.slice(start, end) : "";
}

function safeJsonText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return "{}";
  }
}

interface ExcerptSection {
  header: string;
  body: string;
}

function renderRoundSections(round: readonly Message[]): ExcerptSection[] {
  const sections: ExcerptSection[] = [];
  for (const msg of round) {
    for (const block of msg.content) {
      switch (block.type) {
        case "text":
          sections.push({ header: `[${msg.role}]`, body: block.text });
          break;
        case "thinking":
          if (block.text.length > 0) {
            sections.push({ header: "[assistant thinking]", body: block.text });
          }
          break;
        case "image":
          sections.push({ header: `[${msg.role}]`, body: toolResultText([block]) });
          break;
        case "tool_use":
          sections.push({
            header: `[assistant tool_use: ${block.name} (${block.id})]`,
            body: safeJsonText(block.input),
          });
          break;
        case "tool_result": {
          const header = `[${msg.role} tool_result: ${block.tool_use_id}${block.is_error ? " error" : ""}]`;
          if (Array.isArray(block.content) && block.content.length > 1) {
            for (const part of block.content) {
              const partText = toolResultText([part]);
              if (partText.length > 0) {
                sections.push({ header, body: partText });
              }
            }
          } else {
            sections.push({ header, body: toolResultText(block.content) });
          }
          break;
        }
      }
    }
  }
  return sections;
}

function boundSectionBody(body: string, maxBodyChars: number): string {
  if (body.length <= maxBodyChars) return body;
  if (maxBodyChars <= 0) return "";
  if (maxBodyChars <= TRUNCATED_SECTION_PREFIX.length) {
    return sliceTailUnicodeSafe(body, maxBodyChars);
  }
  return (
    TRUNCATED_SECTION_PREFIX +
    sliceTailUnicodeSafe(body, maxBodyChars - TRUNCATED_SECTION_PREFIX.length)
  );
}

function formatBoundedRoundExcerpt(round: readonly Message[], maxChars: number): string {
  if (maxChars <= 0) return "";
  const allSections = renderRoundSections(round);
  if (allSections.length === 0) return "";

  let firstKept = allSections.length;
  let overhead = 0;
  for (let index = allSections.length - 1; index >= 0; index -= 1) {
    const section = allSections[index];
    if (!section) continue;
    const separator = firstKept < allSections.length ? SECTION_SEPARATOR.length : 0;
    const cost = section.header.length + 1 + separator;
    if (overhead + cost >= maxChars) break;
    overhead += cost;
    firstKept = index;
  }
  if (firstKept === allSections.length) {
    return sliceTailUnicodeSafe(allSections.at(-1)?.header ?? "", maxChars);
  }
  const keptSections = allSections.slice(firstKept);
  let remainingBodyChars = maxChars - overhead;
  const bodyBudgets = keptSections.map(() => 0);
  const bySize = keptSections
    .map((section, index) => ({ index, length: section.body.length }))
    .sort((left, right) => left.length - right.length);
  for (const [position, section] of bySize.entries()) {
    const share = Math.floor(remainingBodyChars / (bySize.length - position));
    const budget = Math.min(section.length, share);
    bodyBudgets[section.index] = budget;
    remainingBodyChars -= budget;
  }
  return keptSections
    .map(
      (section, index) =>
        `${section.header}\n${boundSectionBody(section.body, bodyBudgets[index] ?? 0)}`,
    )
    .join(SECTION_SEPARATOR);
}

function buildOversizedRoundExcerpt(
  lastRound: readonly Message[],
  earlierDropped: number,
  budgetTokens: number,
): Message[] {
  const notice = buildOversizedRoundNoticeMessage(earlierDropped);
  const noticeTokens = estimateConversationTokens([notice]);
  if (budgetTokens <= noticeTokens) {
    const noticeText = notice.content[0]?.type === "text" ? notice.content[0].text : "";
    return [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: sliceTailUnicodeSafe(
              noticeText,
              Math.max(0, budgetTokens * CHARS_PER_TEXT_TOKEN),
            ),
          },
        ],
      },
    ];
  }
  const remainingTokens = budgetTokens - noticeTokens;
  const maxExcerptChars = remainingTokens * CHARS_PER_TEXT_TOKEN;
  const excerptText = formatBoundedRoundExcerpt(lastRound, maxExcerptChars);
  return [
    notice,
    {
      role: "assistant",
      content: [{ type: "text", text: excerptText }],
    },
  ];
}

export function truncateTranscriptForEvaluator(
  messages: Message[],
  budgetTokens: number,
): Message[] {
  if (messages.length === 0 || estimateConversationTokens(messages) <= budgetTokens) {
    return messages;
  }
  const groups = groupByApiRound(messages);
  let totalTokens = 0;
  let keptMessageCount = 0;
  let keptStart = groups.length;
  for (let i = groups.length - 1; i >= 1; i--) {
    const group = groups[i] ?? [];
    const groupTokens = countGroupTokens(group);
    const candidateKeptCount = keptMessageCount + group.length;
    const candidateDropped = messages.length - candidateKeptCount;
    const noticeTokens = estimateConversationTokens([buildOmissionNoticeMessage(candidateDropped)]);
    if (totalTokens + groupTokens + noticeTokens > budgetTokens) break;
    totalTokens += groupTokens;
    keptMessageCount = candidateKeptCount;
    keptStart = i;
  }
  if (keptStart < groups.length) {
    const kept = groups.slice(keptStart).flat();
    const dropped = messages.length - kept.length;
    return [buildOmissionNoticeMessage(dropped), ...kept];
  }
  const lastRound = groups[groups.length - 1] ?? [];
  const earlierDropped = messages.length - lastRound.length;
  return buildOversizedRoundExcerpt(lastRound, earlierDropped, budgetTokens);
}

export const STOP_CONDITION_SYSTEM_PROMPT = `You are evaluating a stop-condition hook in Otherside CLI. Read the conversation transcript carefully, then judge whether the user-provided condition is satisfied.

Your response must be a JSON object with one of these shapes:
- {"ok": true, "reason": "<quote evidence from the transcript that satisfies the condition>"}
- {"ok": false, "reason": "<quote what is missing or what blocks the condition>"}
- {"ok": false, "impossible": true, "reason": "<explain why the condition can never be satisfied>"}

Always include a "reason" field, quoting specific text from the transcript whenever possible. If the transcript does not contain clear evidence that the condition is satisfied, return {"ok": false, "reason": "insufficient evidence in transcript"}.

Only use {"ok": false, "impossible": true} when the condition is genuinely unachievable in this session — for example: the condition is self-contradictory, it depends on a resource or capability that is unavailable, or the assistant has explicitly tried, exhausted reasonable approaches, and stated it cannot be done. Apply your own judgment when deciding this — the assistant claiming the goal is impossible is evidence, not proof; independently confirm the condition is genuinely unachievable rather than deferring to the assistant's self-assessment. Do not use it just because the goal has not been reached yet or because progress is slow. When in doubt, return {"ok": false} without "impossible".`;

export function buildStopConditionUserPrompt(condition: string): string {
  return `Based on the conversation transcript above, has the following stopping condition been satisfied? Answer based on transcript evidence only.

Condition: ${condition}`;
}

export interface StopConditionVerdict {
  ok: boolean;
  reason?: string;
  impossible?: boolean;
}

/** A verdict needs only `ok`; a reason, when given, must be text. */
export function parseStopConditionVerdict(raw: string): StopConditionVerdict | null {
  const unfenced = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(unfenced);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.ok !== "boolean") return null;
  if (parsed.reason !== undefined && typeof parsed.reason !== "string") return null;
  const verdict: StopConditionVerdict = { ok: parsed.ok };
  if (typeof parsed.reason === "string") verdict.reason = parsed.reason;
  if (parsed.impossible === true) verdict.impossible = true;
  return verdict;
}

/** How much of a condition the conversation already quoted is repeated in later feedback. */
const REPEATED_CONDITION_CHARS = 500;
/** What an unmet verdict that gave no reason is reported as. */
export const UNSTATED_VERDICT_REASON = "condition not satisfied";

/**
 * The feedback an unmet stop condition hands the model. The first one quotes
 * the condition in full; once the conversation holds that quote, later ones
 * repeat only its start.
 */
export function stopConditionFeedback(input: {
  condition: string;
  reason: string | undefined;
  messages: readonly Message[];
}): string {
  const { condition, reason, messages } = input;
  const quoted = conversationQuotes(messages, `[${condition}]:`)
    ? clipWithCount(condition, REPEATED_CONDITION_CHARS)
    : condition;
  return `Stop hook feedback:\n[${quoted}]: ${reason ?? UNSTATED_VERDICT_REASON}`;
}

function conversationQuotes(messages: readonly Message[], quote: string): boolean {
  return messages.some(
    (message) =>
      message.role === "user" &&
      message.content.some((block) => block.type === "text" && block.text.includes(quote)),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const VERDICT_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    reason: { type: "string" },
    impossible: { type: "boolean" },
  },
  required: ["ok", "reason"],
  additionalProperties: false,
};

/**
 * A strict schema must require every property, so `impossible` becomes
 * nullable. Strict output follows property order and the prompt's examples
 * close the object after `reason`, so `reason` comes last: placed before
 * `impossible`, the grammar refuses the close the model reaches for and the
 * model keeps writing inside the reason.
 */
const STRICT_VERDICT_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    impossible: { type: ["boolean", "null"] },
    reason: { type: "string" },
  },
  required: ["ok", "impossible", "reason"],
  additionalProperties: false,
};

const VERDICT_OUTPUT_CONFIG = {
  format: {
    type: "json_schema",
    schema: VERDICT_SCHEMA,
  },
};

export function clampVerdictRequest(body: unknown, provider?: ProviderId): unknown {
  if (!isRecord(body)) return body;
  const next = { ...body };

  if ("contents" in next && "generationConfig" in next && isRecord(next.generationConfig)) {
    const genConfig = { ...next.generationConfig };
    genConfig.responseMimeType = "application/json";
    genConfig.responseSchema = {
      type: "OBJECT",
      properties: {
        ok: { type: "BOOLEAN" },
        reason: { type: "STRING" },
        impossible: { type: "BOOLEAN" },
      },
      required: ["ok", "reason"],
    };
    next.generationConfig = genConfig;
    next.tools = [];
    delete next.tool_choice;
    return next;
  }

  if ("input" in next) {
    const existingText = isRecord(next.text) ? next.text : {};
    const schema = provider === "codex" ? STRICT_VERDICT_SCHEMA : VERDICT_SCHEMA;
    next.text = {
      ...existingText,
      format: {
        type: "json_schema",
        name: "response",
        strict: true,
        schema,
      },
    };
    next.tools = [];
    delete next.tool_choice;
    delete next.thinking;
    delete next.output_config;
    return next;
  }

  requestNoThinking(next);
  next.tools = [];
  delete next.tool_choice;
  next.output_config = VERDICT_OUTPUT_CONFIG;
  return next;
}

function stopHookBlockCap(): number {
  const parsed = Number.parseInt(process.env.OTHERSIDE_STOP_HOOK_BLOCK_CAP ?? "", 10);
  return Number.isNaN(parsed) ? STOP_HOOK_BLOCK_CAP_DEFAULT : parsed;
}

const STOP_HOOK_BLOCK_CAP_DEFAULT = 8;

/** Whether this many consecutive blocks overrides them; a cap of zero or less never does. */
export function stopBlockCapReached(blocks: number): boolean {
  const cap = stopHookBlockCap();
  return cap > 0 && blocks > cap;
}

/** The warning the turn ends with once the blocks reached the cap. */
export function stopBlockCapText(blocks: number): string {
  return (
    `A hook blocked the turn from ending ${blocks} consecutive times — overriding and ending turn. ` +
    "For Stop/SubagentStop hooks, check stop_hook_active in the input and return success while it's true. " +
    "Set OTHERSIDE_STOP_HOOK_BLOCK_CAP to raise this limit."
  );
}

import type {
  AgentMessage,
  AgentMessageAddressing,
  AgentMessageParty,
} from "@/kernel/std/types/agent-message.ts";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { Color, Glyph, GUTTER_CONT, GUTTER_HEAD } from "@/ui/theme/theme.ts";
import { renderMarkdownLines } from "@/ui/transcript/markdown/string-view-markdown.ts";
import { outputFoldHint, type TranscriptPresentation } from "@/ui/transcript/presentation.ts";
import { displayNameFor } from "@/ui/transcript/tool-render/args.ts";
import { flattenForPreview } from "@/ui/transcript/tool-render/format.ts";

const MAIN_NAME = "main";
const UNRESOLVED_AGENT_NAME = "Agent";
/** Characters of an id that name an agent nothing else identifies, as a short hash would. */
const SHORT_ID_LENGTH = 7;
const REPLY_MARK = "reply";
const TITLE_PREFIX = Glyph.chevronThin;

interface PartyName {
  readonly name: string;
  readonly description?: string;
}

/**
 * A message from another conversation: the sender, its task, and whom the message
 * reached, then the text as markdown under the output gutter. The compact reading
 * keeps the opening rows; the detailed one shows the whole message.
 */
export function agentMessageLines(
  message: AgentMessage,
  width: number,
  presentation: TranscriptPresentation,
  conversation = MAIN_NAME,
): string[] {
  return [
    ...titleRows(message.addressing, { width, conversation }),
    ...bodyRows(message.body, width, presentation),
  ];
}

// The title is text all the way through, so a screen reader hears who wrote the
// message and whom it reached; the arrow and the dot only separate the parts.
function titleRows(
  addressing: AgentMessageAddressing,
  options: { width: number; conversation: string },
): string[] {
  const sender = partyName(addressing.from);
  const muted = { color: Color.muted };
  const recipient = addressing.to.kind === "main" ? MAIN_NAME : addressing.to.id;
  const title =
    renderTextWithStyles("Message from ", muted) +
    renderTextWithStyles(sender.name, { bold: true, color: Color.titleStrong }) +
    (recipient === options.conversation
      ? ""
      : renderTextWithStyles(` ${Glyph.arrowRight} ${recipient}`, muted)) +
    (sender.description === undefined
      ? ""
      : renderTextWithStyles(`${Glyph.divider}${sender.description}`, { color: Color.text })) +
    (addressing.replyTo === undefined
      ? ""
      : renderTextWithStyles(`${Glyph.divider}${REPLY_MARK}`, muted));
  const prefixWidth = stringWidth(TITLE_PREFIX);
  const continuation = " ".repeat(prefixWidth);
  const prefix = renderTextWithStyles(TITLE_PREFIX, muted);
  return wrapProse(title, Math.max(1, options.width - prefixWidth)).map(
    (row, index) => `${index === 0 ? prefix : continuation}${row}`,
  );
}

function bodyRows(body: string, width: number, presentation: TranscriptPresentation): string[] {
  const bodyWidth = Math.max(1, width - stringWidth(GUTTER_HEAD));
  const rows = renderMarkdownLines(body, bodyWidth);
  const visible = presentation === "compact" ? rows.slice(0, 2) : rows;
  const hidden = rows.length - visible.length;
  const gutter = (text: string): string => renderTextWithStyles(text, { color: Color.muted });
  const output = visible.map(
    (row, index) => `${gutter(index === 0 ? GUTTER_HEAD : GUTTER_CONT)}${row}`,
  );
  if (hidden > 0) {
    output.push(
      ...wrapProse(outputFoldHint(hidden), bodyWidth).map((row) => gutter(GUTTER_CONT + row)),
    );
  }
  return output;
}

/**
 * How a party is named: the main conversation by name, an agent by the definition
 * it runs and its task. An agent nothing identifies is named neutrally, its id cut
 * short, so a raw id never stands as the title.
 */
function partyName(party: AgentMessageParty): PartyName {
  if (party.kind === "main") return { name: MAIN_NAME };
  const typeName =
    party.agentType === undefined
      ? ""
      : displayNameFor("Agent", { subagent_type: party.agentType });
  const description =
    party.description === undefined ? "" : flattenForPreview(party.description).trim();
  return {
    name: typeName.length > 0 ? typeName : unresolvedAgentName(party.id),
    ...(description.length > 0 ? { description } : {}),
  };
}

function unresolvedAgentName(id: string): string {
  const shortId = id.slice(0, SHORT_ID_LENGTH);
  return shortId.length > 0 ? `${UNRESOLVED_AGENT_NAME} ${shortId}` : UNRESOLVED_AGENT_NAME;
}

import type { AttachmentRecord } from "@/engine/session/record/index.ts";
import { nowIso } from "@/engine/session/record/index.ts";
import {
  renderAvailabilityNotice,
  renderInstructionNotice,
} from "@/harness/reminders/availability-notice.ts";
import {
  AVAILABILITY_NOTICE_CONTINUED,
  AVAILABILITY_NOTICE_REMINDER,
  type AvailabilityNotice,
  availabilityPart,
  instructionPart,
  readAvailabilityNotice,
} from "@/kernel/std/types/availability-notice.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { announcedAvailability, availabilityChange } from "./notice.ts";
import type { CurrentAvailability } from "./types.ts";

const ATTACHMENT_TYPE = "availability_notice";

interface RenderedPart {
  readonly part: AvailabilityNotice;
  readonly text: string;
}

/**
 * The blocks a notice reaches the model as: what changed in tools and server
 * connections, then what changed in servers' instructions, each carrying the
 * part it says. A part that says nothing (a list that merely emptied) rides on
 * the first block that does; a notice that says nothing at all has no blocks.
 */
export function availabilityNoticeBlocks(notice: AvailabilityNotice): ContentBlock[] {
  const parts = renderedParts(notice);
  const spoken = parts.filter((rendered) => rendered.text.length > 0);
  const silent = parts.filter((rendered) => rendered.text.length === 0);
  return spoken.map((rendered, index) => {
    const carried = index === 0 ? silent.map((quiet) => quiet.part) : [];
    const marker = index === 0 ? AVAILABILITY_NOTICE_REMINDER : AVAILABILITY_NOTICE_CONTINUED;
    return noticeBlock(Object.assign({}, rendered.part, ...carried), rendered.text, marker);
  });
}

function renderedParts(notice: AvailabilityNotice): RenderedPart[] {
  const parts: RenderedPart[] = [];
  const availability = availabilityPart(notice);
  if (availability !== null) {
    parts.push({ part: availability, text: renderAvailabilityNotice(availability) });
  }
  const instructions = instructionPart(notice);
  if (instructions !== null) {
    parts.push({ part: instructions, text: renderInstructionNotice(instructions.instructions) });
  }
  return parts;
}

export function wrapReminderNoticeText(text: string): string {
  return `<system-reminder>\n${text}\n</system-reminder>`;
}

export function appendNoticeBlocks(messages: Message[], blocks: readonly ContentBlock[]): boolean {
  if (blocks.length === 0) return false;
  const last = messages[messages.length - 1];
  if (last?.role === "user" && last.id === undefined) {
    messages[messages.length - 1] = { ...last, content: [...last.content, ...blocks] };
    return true;
  }
  messages.push({ role: "user", content: [...blocks] });
  return true;
}

function noticeBlock(part: AvailabilityNotice, text: string, marker: string): ContentBlock {
  return {
    type: "text",
    text: wrapReminderNoticeText(text),
    reminder_type: marker,
    availabilityNotice: part,
  };
}

/**
 * Tells the conversation what changed since the notices it holds, at its end:
 * the blocks join the last user message unless that one is a submission of its
 * own, the same place a resume puts them back. Messages already sent are never
 * rewritten — the last one is replaced, not mutated, since a fork may share it.
 * A change with nothing to say waits for the next one that has. Returns the
 * notice to record, or null when nothing was told.
 */
export function announceAvailability(
  messages: Message[],
  current: CurrentAvailability,
): AvailabilityNotice | null {
  const notice = availabilityChange(announcedAvailability(messages), current);
  if (notice === null) return null;
  const blocks = availabilityNoticeBlocks(notice);
  if (!appendNoticeBlocks(messages, blocks)) return null;
  return notice;
}

export function availabilityNoticeRecord(notice: AvailabilityNotice): AttachmentRecord {
  return {
    type: "attachment",
    ts: nowIso(),
    attachment: { type: ATTACHMENT_TYPE, notice },
  };
}

/** The notice a stored attachment holds, or null when it holds none. */
export function readAvailabilityNoticeAttachment(attachment: unknown): AvailabilityNotice | null {
  if (!isAvailabilityNoticeAttachment(attachment)) return null;
  return readAvailabilityNotice(attachment.notice);
}

export function isAvailabilityNoticeAttachment(
  attachment: unknown,
): attachment is { type: typeof ATTACHMENT_TYPE; notice: unknown } {
  return isRecord(attachment) && attachment.type === ATTACHMENT_TYPE;
}

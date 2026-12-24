import {
  appendNoticeBlocks,
  wrapReminderNoticeText,
} from "@/engine/session/availability/delivery.ts";
import { type AttachmentRecord, nowIso } from "@/engine/session/record/index.ts";
import {
  type OpeningFile,
  openingModelListing,
  type SessionOpening,
} from "@/engine/translator/opening.ts";
import { renderOpeningNotice } from "@/harness/reminders/opening-notice.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";
import { type ModelListing, modelListingChange } from "@/kernel/std/types/model-listing.ts";
import {
  type InstructionFilesChange,
  OPENING_NOTICE_REMINDER,
  type OpeningNotice,
  readOpeningNotice,
} from "@/kernel/std/types/opening-notice.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

export const OPENING_NOTICE_ATTACHMENT_TYPE = "opening_notice";

export interface PresentOpening {
  readonly currentDate?: string;
  /** Absent when only what the conversation must know at once is checked. */
  readonly files?: readonly OpeningFile[];
  /** The folder the conversation may write temporary files to. */
  readonly scratchpad?: string;
  /** The models the conversation may hand work to. */
  readonly modelListing?: ModelListing;
}

interface AnnouncedOpeningState {
  currentDate?: string;
  scratchpad?: string;
  /** The latest listing a notice carried; until one does, the prompt's own stands. */
  modelListing?: ModelListing;
  readonly files: Map<string, OpeningFile>;
}

function isTrackedInstructionFile(file: OpeningFile): boolean {
  return file.scope !== "automem";
}

export function announcedOpeningState(
  opening: SessionOpening,
  messages: readonly Message[],
): AnnouncedOpeningState {
  const files = new Map<string, OpeningFile>();
  for (const file of opening.files) {
    if (isTrackedInstructionFile(file)) files.set(file.path, file);
  }
  const state: AnnouncedOpeningState = {
    ...(opening.currentDate !== undefined ? { currentDate: opening.currentDate } : {}),
    ...(opening.scratchpad !== undefined ? { scratchpad: opening.scratchpad } : {}),
    files,
  };
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "text" && block.openingNotice !== undefined) {
        foldOpeningNotice(state, block.openingNotice);
      }
    }
  }
  return state;
}

function foldOpeningNotice(state: AnnouncedOpeningState, notice: OpeningNotice): void {
  if (notice.currentDate !== undefined) state.currentDate = notice.currentDate;
  if (notice.scratchpad !== undefined) state.scratchpad = notice.scratchpad;
  if (notice.models !== undefined) state.modelListing = notice.models.listing;
  if (notice.files !== undefined) {
    for (const removedPath of notice.files.removed) state.files.delete(removedPath);
    for (const file of notice.files.updated) {
      if (isTrackedInstructionFile(file)) state.files.set(file.path, file);
    }
  }
}

function diffInstructionFiles(
  announced: ReadonlyMap<string, OpeningFile>,
  presentFiles: readonly OpeningFile[],
): InstructionFilesChange | null {
  const trackedPresent = presentFiles.filter(isTrackedInstructionFile);
  const presentByPath = new Set(trackedPresent.map((file) => file.path));
  const updated = trackedPresent.filter((file) => {
    const existing = announced.get(file.path);
    return (
      existing === undefined || existing.content !== file.content || existing.scope !== file.scope
    );
  });
  const removed = [...announced.keys()].filter((path) => !presentByPath.has(path));
  if (updated.length === 0 && removed.length === 0) return null;
  return {
    updated: updated.map(({ path, scope, content }) => ({ path, scope, content })),
    removed,
  };
}

export function openingChange(
  opening: SessionOpening,
  messages: readonly Message[],
  present: PresentOpening,
): OpeningNotice | null {
  const announced = announcedOpeningState(opening, messages);
  const dateChanged =
    announced.currentDate !== undefined &&
    present.currentDate !== undefined &&
    present.currentDate !== announced.currentDate;
  const scratchpadChanged =
    announced.scratchpad !== undefined &&
    present.scratchpad !== undefined &&
    present.scratchpad !== announced.scratchpad;
  const files =
    present.files === undefined ? null : diffInstructionFiles(announced.files, present.files);
  const told =
    announced.modelListing ??
    (present.modelListing && openingModelListing(opening, present.modelListing.scope));
  const models =
    told === undefined || present.modelListing === undefined
      ? null
      : modelListingChange(told, present.modelListing);
  const notice: OpeningNotice = {
    ...(dateChanged && present.currentDate !== undefined
      ? { currentDate: present.currentDate }
      : {}),
    ...(files !== null ? { files } : {}),
    ...(scratchpadChanged && present.scratchpad !== undefined
      ? { scratchpad: present.scratchpad }
      : {}),
    ...(models !== null ? { models } : {}),
  };
  return Object.keys(notice).length > 0 ? notice : null;
}

export function openingNoticeBlocks(notice: OpeningNotice): ContentBlock[] {
  const text = renderOpeningNotice(notice);
  if (text.length === 0) return [];
  return [
    {
      type: "text",
      text: wrapReminderNoticeText(text),
      reminder_type: OPENING_NOTICE_REMINDER,
      openingNotice: notice,
    },
  ];
}

export function announceOpeningChanges(
  messages: Message[],
  opening: SessionOpening,
  present: PresentOpening,
): OpeningNotice | null {
  const notice = openingChange(opening, messages, present);
  if (notice === null) return null;
  const blocks = openingNoticeBlocks(notice);
  if (!appendNoticeBlocks(messages, blocks)) return null;
  return notice;
}

export function openingNoticeRecord(notice: OpeningNotice): AttachmentRecord {
  return {
    type: "attachment",
    ts: nowIso(),
    attachment: { type: OPENING_NOTICE_ATTACHMENT_TYPE, notice },
  };
}

export function isOpeningNoticeAttachment(
  attachment: unknown,
): attachment is { type: typeof OPENING_NOTICE_ATTACHMENT_TYPE; notice: unknown } {
  return isRecord(attachment) && attachment.type === OPENING_NOTICE_ATTACHMENT_TYPE;
}

export function readOpeningNoticeAttachment(attachment: unknown): OpeningNotice | null {
  if (!isOpeningNoticeAttachment(attachment)) return null;
  return readOpeningNotice(attachment.notice);
}

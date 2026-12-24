import { isMemoryScope, type MemoryScope } from "@/kernel/std/types/memory.ts";
import {
  type ModelListingChange,
  readModelListingChange,
} from "@/kernel/std/types/model-listing.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

export interface OpeningFileEntry {
  readonly path: string;
  readonly scope: MemoryScope;
  readonly content: string;
}

export interface InstructionFilesChange {
  readonly updated: readonly OpeningFileEntry[];
  readonly removed: readonly string[];
}

export interface OpeningNotice {
  readonly currentDate?: string;
  readonly files?: InstructionFilesChange;
  /** The folder this conversation writes temporary files to from here on. */
  readonly scratchpad?: string;
  /** The models work may be handed to from here on, with what left and joined the list. */
  readonly models?: ModelListingChange;
}

export const OPENING_NOTICE_REMINDER = "opening_notice";

function readOpeningFileEntry(value: unknown): OpeningFileEntry | null {
  if (!isRecord(value)) return null;
  if (typeof value.path !== "string" || typeof value.content !== "string") return null;
  if (!isMemoryScope(value.scope)) return null;
  return {
    path: value.path,
    scope: value.scope,
    content: value.content,
  };
}

function readInstructionFilesChange(value: unknown): InstructionFilesChange | null {
  if (!isRecord(value) || !Array.isArray(value.updated) || !Array.isArray(value.removed)) {
    return null;
  }
  const updated: OpeningFileEntry[] = [];
  for (const item of value.updated) {
    const parsed = readOpeningFileEntry(item);
    if (parsed === null) return null;
    updated.push(parsed);
  }
  const removed: string[] = [];
  for (const item of value.removed) {
    if (typeof item !== "string") return null;
    removed.push(item);
  }
  if (updated.length === 0 && removed.length === 0) return null;
  return { updated, removed };
}

export function readOpeningNotice(value: unknown): OpeningNotice | null {
  if (!isRecord(value)) return null;
  const currentDate = typeof value.currentDate === "string" ? value.currentDate : undefined;
  const scratchpad = typeof value.scratchpad === "string" ? value.scratchpad : undefined;
  const files = value.files !== undefined ? readInstructionFilesChange(value.files) : null;
  const models = readModelListingChange(value.models);
  const notice: OpeningNotice = {
    ...(currentDate !== undefined ? { currentDate } : {}),
    ...(files !== null ? { files } : {}),
    ...(scratchpad !== undefined ? { scratchpad } : {}),
    ...(models !== null ? { models } : {}),
  };
  return Object.keys(notice).length > 0 ? notice : null;
}

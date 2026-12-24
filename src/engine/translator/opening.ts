import { openScratchpad, scratchpadDir } from "@/harness/routines/scratchpad.ts";
import type { MemoryScope } from "@/kernel/std/types/memory.ts";
import type { ModelListing } from "@/kernel/std/types/model-listing.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { collectMemoryFiles } from "@/kernel/storage/memory/loader.ts";

export interface OpeningFile {
  path: string;
  scope: MemoryScope;
  content: string;
}

export interface SessionOpening {
  cwd: string;
  files: OpeningFile[];
  currentDate?: string;
  gitStatus?: string;
  /** The scratchpad the system prompt names; absent in openings recorded before it was kept. */
  scratchpad?: string;
  /** The models the system prompt lists, once for each scope the conversation has run under. */
  modelListings?: ModelListing[];
}

export interface OpeningSeed {
  cwd: string;
  currentDate?: string;
  gitStatus?: string;
  scratchpad?: string;
}

const openingBySession = new Map<string, SessionOpening>();

export function isMainConversation(
  ctx: Pick<RequestContext, "agentOwnerId" | "isForkChild">,
): boolean {
  return ctx.agentOwnerId === undefined && ctx.isForkChild !== true;
}

export function captureOpeningFiles(cwd: string): OpeningFile[] {
  return collectMemoryFiles(cwd).map(({ path, scope, content }) => ({
    path,
    scope,
    content,
  }));
}

export function buildSessionOpening(seed: OpeningSeed): SessionOpening {
  return {
    cwd: seed.cwd,
    files: captureOpeningFiles(seed.cwd),
    ...(seed.currentDate !== undefined ? { currentDate: seed.currentDate } : {}),
    ...(seed.gitStatus !== undefined ? { gitStatus: seed.gitStatus } : {}),
    ...(seed.scratchpad !== undefined ? { scratchpad: seed.scratchpad } : {}),
  };
}

export function openingModelListing(
  opening: SessionOpening,
  scope: string,
): ModelListing | undefined {
  return opening.modelListings?.find((listing) => listing.scope === scope);
}

/** Keeps the first listing of each scope; false when the opening already has one for this scope. */
export function keepModelListing(opening: SessionOpening, listing: ModelListing): boolean {
  if (openingModelListing(opening, listing.scope) !== undefined) return false;
  opening.modelListings = [...(opening.modelListings ?? []), listing];
  return true;
}

export function getSessionOpening(sessionId: string, cwd?: string): SessionOpening | undefined {
  const existing = openingBySession.get(sessionId);
  if (existing === undefined) return undefined;
  if (cwd !== undefined && existing.cwd !== cwd) return undefined;
  return existing;
}

export function setSessionOpening(sessionId: string, opening: SessionOpening): void {
  openingBySession.set(sessionId, opening);
}

/**
 * The opening with the scratchpad `sessionId` named in its requests. One recorded
 * before the scratchpad was kept named the session's own.
 */
export function openingAsSentBy(sessionId: string, opening: SessionOpening): SessionOpening {
  if (opening.scratchpad !== undefined) return opening;
  return { ...opening, scratchpad: scratchpadDir({ cwd: opening.cwd, sessionId }) };
}

/** A conversation going on under another session id keeps what it opened with. */
export function moveSessionOpening(fromId: string, toId: string): void {
  const opening = openingBySession.get(fromId);
  if (opening === undefined) return;
  openingBySession.set(toId, openingAsSentBy(fromId, opening));
  openingBySession.delete(fromId);
}

export function clearSessionOpening(sessionId: string): void {
  openingBySession.delete(sessionId);
}

export function resolveTurnOpening(
  ctx: Pick<RequestContext, "sessionId" | "cwd" | "originalCwd" | "agentOwnerId" | "isForkChild">,
  seed: Omit<OpeningSeed, "cwd" | "scratchpad">,
): SessionOpening {
  const fullSeed: OpeningSeed = { cwd: ctx.cwd, scratchpad: openScratchpad(ctx), ...seed };
  if (!isMainConversation(ctx)) return buildSessionOpening(fullSeed);
  const existing = getSessionOpening(ctx.sessionId, ctx.cwd);
  if (existing !== undefined) return existing;
  const created = buildSessionOpening(fullSeed);
  openingBySession.set(ctx.sessionId, created);
  return created;
}

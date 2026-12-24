import { delegationListing } from "@/engine/model/facts/available-models.ts";
import { sessionGitStatus } from "@/engine/queue/runtime/git-status.ts";
import { currentLocalISODate } from "@/engine/queue/runtime/turn-prompts.ts";
import { conversationOpeningRecord } from "@/engine/session/opening/index.ts";
import { appendRecord } from "@/engine/session/persist.ts";
import type { Session } from "@/engine/session/record/index.ts";
import {
  buildSessionOpening,
  getSessionOpening,
  isMainConversation,
  keepModelListing,
  type SessionOpening,
  setSessionOpening,
} from "@/engine/translator/index.ts";
import { openScratchpad } from "@/harness/routines/scratchpad.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

type OpeningContext = Pick<
  RequestContext,
  | "sessionId"
  | "cwd"
  | "originalCwd"
  | "agentOwnerId"
  | "isForkChild"
  | "provider"
  | "multiProvider"
>;

export interface EnsuredOpening {
  opening: SessionOpening | null;
  created: boolean;
}

/** Openings a request outside the conversation's turns made, with no transcript at hand to write them to. */
const unrecorded = new WeakSet<SessionOpening>();

/**
 * The opening of the main conversation, made at its first request. It is written to the
 * transcript by the first caller that has the session, so a resume begins with it, and again
 * when it gains the model list of a scope the conversation had not run under.
 */
export async function ensureSessionOpening(
  ctx: OpeningContext,
  session?: Session,
): Promise<EnsuredOpening> {
  if (!isMainConversation(ctx)) return { opening: null, created: false };
  const existing = getSessionOpening(ctx.sessionId, ctx.cwd);
  const opening = existing ?? (await makeOpening(ctx));
  const created = existing === undefined;
  const listed = keepModelListing(opening, delegationListing(ctx, ctx.multiProvider === true));
  const unwritten = unrecorded.delete(opening) || created || listed;
  if (unwritten && session === undefined) {
    unrecorded.add(opening);
  } else if (unwritten && session !== undefined) {
    await appendRecord(session, conversationOpeningRecord(opening)).catch(() => {});
  }
  return { opening, created };
}

async function makeOpening(
  ctx: Pick<RequestContext, "sessionId" | "cwd" | "originalCwd">,
): Promise<SessionOpening> {
  const gitStatus = await sessionGitStatus(ctx.cwd);
  const opening = buildSessionOpening({
    cwd: ctx.cwd,
    scratchpad: openScratchpad(ctx),
    currentDate: currentLocalISODate(),
    ...(gitStatus !== null ? { gitStatus } : {}),
  });
  setSessionOpening(ctx.sessionId, opening);
  return opening;
}

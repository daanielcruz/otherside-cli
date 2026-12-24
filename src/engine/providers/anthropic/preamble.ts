import { createHash } from "node:crypto";
import type { SessionSignIn } from "@/engine/accounts/session-sign-in.ts";
import type { PromptPosition } from "@/kernel/std/types/prompt-position.ts";
import { CLAUDE_CODE_VERSION, wireEntrypoint } from "./_infra/fingerprint.ts";
import { CCH_PLACEHOLDER } from "./cch.ts";
import type { WireEntrypoint } from "./client-identity.ts";

const FINGERPRINT_SALT = "59cf53e54c78";
const FINGERPRINT_CHAR_INDICES = [4, 7, 20];

/**
 * The chain field carries a request id and nothing else. A stored value can be
 * empty, truncated, or left over from a shape that was never a request id, and
 * a malformed chain reads worse than no chain, so the field is written only
 * while the stored value still looks like one.
 */
const REQUEST_ID_PATTERN = /^req_[A-Za-z0-9_-]{1,36}$/;

function attributionFingerprint(firstMessageText: string): string {
  const chars = FINGERPRINT_CHAR_INDICES.map((i) => firstMessageText[i] || "0").join("");
  return createHash("sha256")
    .update(`${FINGERPRINT_SALT}${chars}${CLAUDE_CODE_VERSION}`)
    .digest("hex")
    .slice(0, 3);
}

export interface BillingLine {
  entrypoint: WireEntrypoint;
  /** The request carries the attestation placeholder its transport fills in. */
  attested: boolean;
  subagent: boolean;
  previousRequestId?: string;
  /** The prompt the request answers; a subagent names only the prompt's id. */
  promptPosition?: PromptPosition;
}

const PROMPT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TURN_ORIGIN_PATTERN = /^[a-z][a-z_]{0,31}$/;

/**
 * The prompt fields of the billing line. A main-conversation request names the
 * prompt, what opened its turn and the prompt and turn counts; an agent's
 * request names only the prompt its parent was answering.
 */
function promptTail(position: PromptPosition | undefined, subagent: boolean): string {
  if (position === undefined || !PROMPT_ID_PATTERN.test(position.promptId)) return "";
  const id = ` cc_prompt_id=${position.promptId};`;
  if (subagent) return id;
  const origin = TURN_ORIGIN_PATTERN.test(position.origin)
    ? ` cc_turn_origin=${position.origin};`
    : "";
  const counts =
    position.promptIndex >= 0 && position.turnIndex >= 1
      ? ` cc_prompt_index=${position.promptIndex}; cc_turn_index=${position.turnIndex};`
      : "";
  return `${id}${origin}${counts}`;
}

export function billingHeaderLine(firstMessageText: string, line: BillingLine): string {
  const version = `${CLAUDE_CODE_VERSION}.${attributionFingerprint(firstMessageText)}`;
  const attestation = line.attested ? ` cch=${CCH_PLACEHOLDER};` : "";
  const subagentTail = line.subagent ? " cc_is_subagent=true;" : "";
  const chained =
    line.previousRequestId !== undefined && REQUEST_ID_PATTERN.test(line.previousRequestId)
      ? line.previousRequestId
      : undefined;
  const previousRequestTail = chained ? ` cc_prev_req=${chained};` : "";
  const prompt = line.attested ? promptTail(line.promptPosition, line.subagent) : "";
  return `x-anthropic-billing-header: cc_version=${version}; cc_entrypoint=${line.entrypoint};${attestation}${subagentTail}${previousRequestTail}${prompt}`;
}

function billingHeader(
  signIn: SessionSignIn | null,
  firstMessageText: string,
  subagent: boolean,
  previousRequestId?: string,
  promptPosition?: PromptPosition,
): string {
  return billingHeaderLine(firstMessageText, {
    entrypoint: wireEntrypoint(signIn),
    attested: true,
    subagent,
    ...(previousRequestId !== undefined ? { previousRequestId } : {}),
    ...(promptPosition !== undefined ? { promptPosition } : {}),
  });
}

export function systemBillingHeader(
  signIn: SessionSignIn | null,
  firstMessageText = "",
  previousRequestId?: string,
  promptPosition?: PromptPosition,
): string {
  return billingHeader(signIn, firstMessageText, false, previousRequestId, promptPosition);
}

export function subagentBillingHeader(
  signIn: SessionSignIn | null,
  firstMessageText = "",
  previousRequestId?: string,
  promptPosition?: PromptPosition,
): string {
  return billingHeader(signIn, firstMessageText, true, previousRequestId, promptPosition);
}

export const SYSTEM_OPENER = "You are Claude Code, Anthropic's official CLI for Claude.";

export const SUBAGENT_OPENER = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";

import {
  isSessionSignInStop,
  resolveSessionSignIn,
  type SessionSignIn,
  type SessionSignInRef,
} from "@/engine/accounts/session-sign-in.ts";
import { signInGuidance } from "@/engine/accounts/sign-in-guidance.ts";
import {
  type CodexApiKeyCreds,
  type CredentialsBundle,
  credentialsSnapshot,
  isCodexApiKeyCredential,
} from "@/kernel/storage/credentials.ts";
import { platformOffersModel } from "./platform/models.ts";

/**
 * The two ways a Codex sign-in signs requests: a ChatGPT account through the
 * Codex backend, or an OpenAI Platform key through the public Responses API.
 */
export const CODEX_LANES = ["oauth", "api_key"] as const;
export type CodexLane = (typeof CODEX_LANES)[number];

interface Lane {
  /** Whether the sign-in is a ChatGPT account, which plan usage, images, search, dictation and spoken conversation need. */
  readonly chatgptAccount: boolean;
  /** Whether a model the catalog marks for Responses Lite is sent in that shape. */
  readonly responsesLite: boolean;
  /** Whether a request outside Responses Lite searches with the hosted `web_search` tool rather than the WebSearch function. */
  readonly hostedWebSearch: boolean;
  /** How the usage panel names where the sign-in comes from. */
  readonly sourceLabel: string;
}

const LANES: Record<CodexLane, Lane> = {
  oauth: {
    chatgptAccount: true,
    responsesLite: true,
    hostedWebSearch: true,
    sourceLabel: "ChatGPT OAuth",
  },
  api_key: {
    chatgptAccount: false,
    responsesLite: false,
    hostedWebSearch: false,
    sourceLabel: "OpenAI API key",
  },
};

/** How a request body is shaped on a lane. */
export interface CodexBodyShape {
  responsesLite: boolean;
  hostedWebSearch: boolean;
}

/** The body shape of a request on `lane` for a model the catalog does or does not mark for Responses Lite. */
export function codexBodyShape(lane: CodexLane, catalogResponsesLite: boolean): CodexBodyShape {
  const responsesLite = catalogResponsesLite && LANES[lane].responsesLite;
  return { responsesLite, hostedWebSearch: !responsesLite && LANES[lane].hostedWebSearch };
}

/** The Platform key a stored credential holds, or null for ChatGPT tokens. */
export function codexApiKeyOf(credential: unknown): CodexApiKeyCreds | null {
  return isCodexApiKeyCredential(credential) ? credential : null;
}

/** The Platform key a sign-in signs with, or null when it signs with ChatGPT tokens. */
export function codexSignInApiKey(signIn: SessionSignIn): CodexApiKeyCreds | null {
  if (signIn.kind === "extra") {
    return signIn.entry.kind === "api_key" ? codexApiKeyOf(signIn.entry.credential) : null;
  }
  return codexApiKeyOf(credentialsSnapshot().codex);
}

/** The lane of the standard sign-in stored in `bundle`; a signed-out store reads as `oauth`. */
export function storedCodexLane(bundle: CredentialsBundle | null): CodexLane {
  return codexApiKeyOf(bundle?.codex) ? "api_key" : "oauth";
}

/** The lane a sign-in's requests take; a sign-in that can no longer be used reads as `oauth`. */
export function codexSignInLane(signIn: SessionSignIn | null): CodexLane {
  return signIn !== null && codexSignInApiKey(signIn) ? "api_key" : "oauth";
}

/** The session's Codex sign-in, or null when it can no longer be used; its request stops on its own. */
export function codexSignInForQuestion(
  ref: SessionSignInRef | null | undefined,
): SessionSignIn | null {
  try {
    return resolveSessionSignIn(ref, "codex");
  } catch (error) {
    if (isSessionSignInStop(error)) return null;
    throw error;
  }
}

/** The lane the request's sign-in takes; no request asks about the standard sign-in. */
export function codexLaneFor(ref: SessionSignInRef | null | undefined): CodexLane {
  return codexSignInLane(codexSignInForQuestion(ref));
}

export function codexLaneFacts(lane: CodexLane): Lane {
  return LANES[lane];
}

/** Whether a sign-in can use `modelId`: a ChatGPT account every catalog model, a key those the Platform listed. */
export function codexSignInModelAvailable(signIn: SessionSignIn | null, modelId: string): boolean {
  const key = signIn === null ? null : codexSignInApiKey(signIn);
  return key === null || platformOffersModel(key, modelId);
}

/** Why a ChatGPT-only feature refuses a Platform key sign-in. */
export function chatgptOnlyRefusal(feature: string): string {
  return `${feature} needs a ChatGPT sign-in; the Codex sign-in in use is an OpenAI API key. To use it, ${signInGuidance("codex")} and sign in with ChatGPT.`;
}

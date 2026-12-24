import type { SessionSignIn } from "@/engine/accounts/session-sign-in.ts";
import type { ProviderServiceContext } from "@/engine/contract/types.ts";
import { bedrockModelAvailable } from "@/engine/providers/anthropic/bedrock/model-access.ts";
import { bedrockTransport } from "@/engine/providers/anthropic/bedrock/transport.ts";
import {
  directModelAvailable,
  directTransport,
} from "@/engine/providers/anthropic/direct-transport.ts";
import type { FailureTextInput } from "@/engine/providers/anthropic/error-text.ts";
import { anthropicExtraSignIn } from "@/engine/providers/anthropic/extra-sign-ins.ts";
import type { LaneTransport } from "@/engine/providers/anthropic/lane-transport.ts";
import { anthropicSignInForQuestion } from "@/engine/providers/anthropic/request-sign-in.ts";
import {
  type AnthropicLane,
  anthropicBedrockSelected,
  type CredentialsBundle,
  credentialsSnapshot,
  resolveAnthropicSignIn,
} from "@/kernel/storage/credentials.ts";

export type { AnthropicLane };

interface Lane {
  readonly transport: LaneTransport;
  /** Whether the sign-in carries a subscription plan with usage limits to read and show. */
  readonly planUsage: boolean;
}

const LANES: Record<AnthropicLane, Lane> = {
  oauth: { transport: directTransport, planUsage: true },
  api_key: { transport: directTransport, planUsage: false },
  bedrock: { transport: bedrockTransport, planUsage: false },
};

/** The lane requests take with `bundle`; a signed-out direct selection reads as `oauth`. */
export function anthropicLane(bundle: CredentialsBundle | null): AnthropicLane {
  const signIn = resolveAnthropicSignIn(bundle);
  if (signIn) return signIn.lane;
  return anthropicBedrockSelected(bundle) ? "bedrock" : "oauth";
}

/**
 * The lane a sign-in's requests take: the standard sign-in's as storage and the
 * environment choose it today, an entry's by its kind. A sign-in that can no
 * longer be used answers with the direct lane; its request stops when it reads
 * its credential.
 */
export function signInLane(
  signIn: SessionSignIn | null,
  credentials?: CredentialsBundle | null,
): AnthropicLane {
  if (signIn === null) return "oauth";
  if (signIn.kind === "standard") return anthropicLane(credentials ?? credentialsSnapshot());
  return anthropicExtraSignIn(signIn.entry)?.lane ?? "oauth";
}

/** The transport of the request's sign-in; a listing with no request asks about the standard sign-in. */
export function requestTransport(ctx: ProviderServiceContext | null): LaneTransport {
  return LANES[signInLane(anthropicSignInForQuestion(ctx), ctx?.credentials)].transport;
}

export function anthropicFailureText(
  signIn: SessionSignIn | null,
  input: FailureTextInput,
): string {
  return LANES[signInLane(signIn)].transport.failureText(input);
}

/** Whether a sign-in can use `model`: its own lane's answer, with its own memory of refusals. */
export function signInModelAvailable(signIn: SessionSignIn, model: string): boolean {
  return signInLane(signIn) === "bedrock"
    ? bedrockModelAvailable(model, signIn)
    : directModelAvailable(model, signIn);
}

/** Whether the sign-in in `bundle` exists and has plan usage. */
export function signInHasPlanUsage(bundle: CredentialsBundle | null): boolean {
  const signIn = resolveAnthropicSignIn(bundle);
  return signIn !== null && LANES[signIn.lane].planUsage;
}

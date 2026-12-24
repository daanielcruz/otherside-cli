import { standardQuotaAccount } from "@/engine/accounts/quota-account.ts";
import type { SessionSignInRef } from "@/engine/accounts/session-sign-in.ts";
import {
  API_MESSAGES_URL,
  anthropicWireModelId,
  fingerprint,
} from "@/engine/providers/anthropic/_infra/fingerprint.ts";
import { authorizationHeader } from "@/engine/providers/anthropic/auth.ts";
import {
  CONTEXT_MANAGEMENT_BETA,
  INTERLEAVED_THINKING_BETA,
  OAUTH_BETA,
  PROMPT_CACHING_SCOPE_BETA,
  REDACT_THINKING_BETA,
} from "@/engine/providers/anthropic/betas.ts";
import { signInHasPlanUsage } from "@/engine/providers/anthropic/lane.ts";
import { anthropicUserIdMetadata } from "@/engine/providers/anthropic/metadata.ts";
import { ingestAnthropicHeaders } from "@/engine/providers/anthropic/rate-limits.ts";
import { anthropicSignInForQuestion } from "@/engine/providers/anthropic/request-sign-in.ts";
import { loadConfig } from "@/kernel/config/config.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { PermissionMode, RequestContext } from "@/kernel/std/types/request.ts";
import { loadAll } from "@/kernel/storage/credentials.ts";

// A one-token request to Haiku 4.5 answers with the plan's rate-limit headers;
// the same request to Haiku 5.5 is answered 429 without them.
const QUOTA_PROBE_MODEL = "claude-haiku-4-5";
const QUOTA_PROBE_BETAS = [
  OAUTH_BETA,
  INTERLEAVED_THINKING_BETA,
  REDACT_THINKING_BETA,
  CONTEXT_MANAGEMENT_BETA,
  PROMPT_CACHING_SCOPE_BETA,
].join(",");

type QuotaProbeBroker = {
  read(): { provider: ProviderId; permissionMode: PermissionMode };
};

/**
 * Sends a background request to fetch and cache the standard sign-in's usage
 * limits. A session on an extra sign-in sends none: its limits are read from the
 * headers of its first reply, without spending a request of its plan on asking.
 */
export async function probeQuotaStatus(
  session: SessionSignInRef | null,
  broker?: QuotaProbeBroker,
): Promise<void> {
  const signIn = anthropicSignInForQuestion(session);
  if (signIn?.kind !== "standard") return;
  try {
    const provider = broker
      ? broker.read().provider
      : ((await loadConfig().catch(() => null))?.defaultProvider ?? "anthropic");

    if (provider !== "anthropic") {
      return;
    }

    if (!signInHasPlanUsage(await loadAll())) {
      return;
    }

    const auth = await authorizationHeader(signIn);
    const sessionId = uuidv4();
    const ctx: RequestContext = {
      provider: "anthropic",
      model: QUOTA_PROBE_MODEL,
      effort: null,
      permissionMode: broker ? broker.read().permissionMode : "accept-edits",
      sessionId,
      cwd: process.cwd(),
      agentic: false,
    };

    const fp = fingerprint(ctx);

    const headers = {
      Authorization: auth,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": fp.userAgent,
      ...fp.extraHeaders,
      "anthropic-beta": QUOTA_PROBE_BETAS,
    };

    const body = {
      model: anthropicWireModelId(QUOTA_PROBE_MODEL),
      max_tokens: 1,
      messages: [{ role: "user", content: "quota" }],
      metadata: {
        user_id: anthropicUserIdMetadata(sessionId, signIn),
      },
    };

    const account = standardQuotaAccount("anthropic");
    const resp = await fetch(API_MESSAGES_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

    ingestAnthropicHeaders(resp.headers, account);
  } catch {
    // Fail silently on errors
  }
}

import { extraTokenSlot } from "@/engine/accounts/extra-sign-in-support.ts";
import { type SessionSignIn, signInKey } from "@/engine/accounts/session-sign-in.ts";
import { signInGuidance } from "@/engine/accounts/sign-in-guidance.ts";
import type { SignInForm } from "@/engine/contract/login.ts";
import type { AuthStrategy } from "@/engine/contract/types.ts";
import { signInConnectionInit } from "@/engine/providers/_shared/connection.ts";
import { API_KEY_FIELD } from "@/engine/providers/_shared/oauth/api-key.ts";
import {
  type AnthropicApiKeyCreds,
  type AnthropicTokens,
  anthropicBedrockSelected,
  isAnthropicOAuthCredential,
  isAnthropicWorkspaceId,
  loadAll,
  resolveAnthropicSignIn,
  saveAnthropicSignIn,
} from "@/kernel/storage/credentials.ts";
import { OAUTH_BETA, VOICE_SCOPE } from "./_infra/fingerprint.ts";
import { createAnthropicOAuth } from "./_infra/oauth.ts";
import { anthropicCredentialOf } from "./request-sign-in.ts";

export type { AnthropicLoginHandle } from "./_infra/oauth.ts";

const oauth = createAnthropicOAuth();
export const { beginLogin, login, loginManual } = oauth;

/** The API-key form, storing what it accepts through `store`. */
export function anthropicApiKeyFormStoringTo(
  store: (credential: AnthropicApiKeyCreds, signal?: AbortSignal) => Promise<void>,
): SignInForm {
  return {
    method: "api_key",
    label: "Use an API key",
    fields: [
      API_KEY_FIELD,
      {
        id: "workspaceId",
        label: "Workspace ID",
        secret: false,
        optional: true,
        description:
          "Optional for workspace-bound keys. Organization keys must name a workspace (wrkspc_…).",
        validate: (value) => {
          if (/[\r\n]/.test(value)) return "Workspace ID must not contain line breaks.";
          return isAnthropicWorkspaceId(value)
            ? null
            : "Workspace ID must use printable ASCII characters without spaces.";
        },
      },
    ],
    save: ({ apiKey = "", workspaceId }, signal) =>
      store({ apiKey, ...(workspaceId ? { workspaceId } : {}) }, signal),
  };
}

export const anthropicApiKeyForm: SignInForm = anthropicApiKeyFormStoringTo((credential, signal) =>
  saveAnthropicSignIn({ lane: "api_key", credential }, signal),
);

const DIRECT_REQUEST_REFUSED =
  "Amazon Bedrock is the Anthropic sign-in in use; this request goes only to the Anthropic API and was not sent.";

export type AnthropicRequestAuth =
  | { kind: "api_key"; credential: AnthropicApiKeyCreds }
  | { kind: "oauth"; credential: AnthropicTokens };

export const Auth: AuthStrategy = {
  async load() {
    const signIn = resolveAnthropicSignIn(await loadAll());
    if (!signIn) return null;
    if (signIn.lane !== "oauth") return { kind: "api_key", raw: signIn.credential };
    return { kind: "oauth", expiresAt: signIn.credential.expiresAt, raw: signIn.credential };
  },
  async refresh(creds) {
    if (creds.kind === "api_key") return creds;
    // Re-resolve so a key selected while an OAuth request was pending is never refreshed.
    const current = await Auth.load();
    if (!current) throw new Error(`No Anthropic credentials — ${signInGuidance("anthropic")}`);
    return current.kind === "api_key" ? current : oauth.Auth.refresh(current);
  },
  isExpired(creds) {
    return creds.kind === "oauth" && oauth.Auth.isExpired(creds);
  },
};

/** Each extra sign-in renews its own tokens, one renewal at a time, written to its entry only. */
const entryOAuth = new Map<string, ReturnType<typeof createAnthropicOAuth>>();

function extraOAuth(signIn: Extract<SessionSignIn, { kind: "extra" }>) {
  const id = signIn.entry.id;
  let flow = entryOAuth.get(id);
  if (!flow) {
    flow = createAnthropicOAuth({
      ...extraTokenSlot("anthropic", id, isAnthropicOAuthCredential),
      requestInit: signInConnectionInit("anthropic", signIn),
    });
    entryOAuth.set(id, flow);
  }
  return flow;
}

/** The direct credential for a request to the Anthropic API; refused while the sign-in is Bedrock. */
export async function currentRequestAuth(signIn: SessionSignIn): Promise<AnthropicRequestAuth> {
  if (signIn.kind === "extra") {
    const credential = anthropicCredentialOf(signIn);
    if (credential?.lane === "bedrock") throw new Error(DIRECT_REQUEST_REFUSED);
    if (credential?.lane === "api_key")
      return { kind: "api_key", credential: credential.credential };
    return { kind: "oauth", credential: await extraOAuth(signIn).currentTokens() };
  }
  const bundle = await loadAll();
  if (anthropicBedrockSelected(bundle)) throw new Error(DIRECT_REQUEST_REFUSED);
  const standard = resolveAnthropicSignIn(bundle);
  if (standard?.lane === "api_key") return { kind: "api_key", credential: standard.credential };
  return { kind: "oauth", credential: await oauth.currentTokens() };
}

/** OAuth tokens of the sign-in that carry the voice scope, asking for it when they do not. */
export async function voiceTokens(signIn: SessionSignIn): Promise<AnthropicTokens> {
  const auth = await currentRequestAuth(signIn);
  if (auth.kind !== "oauth") {
    throw new Error(
      "A spoken conversation requires a claude.ai sign-in; API keys are not supported.",
    );
  }
  if (auth.credential.scopes?.includes(VOICE_SCOPE) === true) return auth.credential;
  return signIn.kind === "extra" ? extraOAuth(signIn).voiceTokens() : oauth.voiceTokens();
}

export async function usesAnthropicOAuth(signIn: SessionSignIn): Promise<boolean> {
  if (signIn.kind === "extra") return anthropicCredentialOf(signIn)?.lane === "oauth";
  return resolveAnthropicSignIn(await loadAll())?.lane === "oauth";
}

export async function currentTokens(signIn: SessionSignIn): Promise<AnthropicTokens> {
  const auth = await currentRequestAuth(signIn);
  if (auth.kind !== "oauth") {
    throw new Error(
      `This Anthropic endpoint requires OAuth; API keys are not supported — ${signInGuidance("anthropic")} and choose OAuth.`,
    );
  }
  return auth.credential;
}

const forcedRefreshes = new Map<string, Promise<AnthropicTokens>>();

export function forceRefreshTokens(
  signIn: SessionSignIn,
  prior?: AnthropicTokens,
): Promise<AnthropicTokens> {
  const key = signInKey(signIn);
  let forcedRefresh = forcedRefreshes.get(key);
  if (!forcedRefresh) {
    forcedRefresh = usesAnthropicOAuth(signIn)
      .then((usesOAuth) => {
        if (!usesOAuth) throw new Error("Anthropic API keys cannot be refreshed.");
        return signIn.kind === "extra"
          ? extraOAuth(signIn).forceRefreshTokens(prior)
          : oauth.forceRefreshTokens(prior);
      })
      .finally(() => {
        forcedRefreshes.delete(key);
      });
    forcedRefreshes.set(key, forcedRefresh);
  }
  return forcedRefresh;
}

/**
 * An organization key can act on several workspaces, so the API refuses it
 * until the request names one. Append where that value can be supplied.
 */
export function workspaceGuidanceFor(responseBody: string): string | null {
  if (!/not scoped to a workspace/i.test(responseBody)) return null;
  return [
    "Set a workspace in /login → Anthropic → Use an API key and paste the Workspace ID (wrkspc_…),",
    "or export ANTHROPIC_WORKSPACE_ID, or add `anthropic-workspace-id: wrkspc_…` to ANTHROPIC_CUSTOM_HEADERS.",
  ].join("\n");
}

/** OAuth-only endpoints must not send an API key as a bearer token. */
export async function authorizationHeader(signIn: SessionSignIn): Promise<string> {
  return `Bearer ${(await currentTokens(signIn)).accessToken}`;
}

export function messagesAuthHeaders(
  auth: AnthropicRequestAuth,
  headers: Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> =
    auth.kind === "api_key"
      ? { "x-api-key": auth.credential.apiKey }
      : { Authorization: `Bearer ${auth.credential.accessToken}` };
  if (auth.kind === "api_key" && auth.credential.workspaceId) {
    const workspaceId = auth.credential.workspaceId;
    if (!isAnthropicWorkspaceId(workspaceId)) {
      throw new Error(
        "Invalid Anthropic workspace ID: use a single ID without spaces or control characters.",
      );
    }
    result["anthropic-workspace-id"] = workspaceId;
  }
  for (const [name, value] of Object.entries(headers)) {
    const lowerName = name.toLowerCase();
    if (
      lowerName === "authorization" ||
      lowerName === "x-api-key" ||
      (lowerName === "anthropic-workspace-id" &&
        auth.kind === "api_key" &&
        Boolean(auth.credential.workspaceId))
    )
      continue;
    if (lowerName === "anthropic-beta" && auth.kind === "api_key") {
      const betas = value.split(",").filter((beta) => beta.trim() !== OAUTH_BETA);
      if (betas.length > 0) result[name] = betas.join(",");
      continue;
    }
    result[name] = value;
  }
  return result;
}

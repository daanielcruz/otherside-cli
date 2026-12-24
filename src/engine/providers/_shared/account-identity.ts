import { createHash } from "node:crypto";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import {
  type AnthropicSignIn,
  type BedrockCredential,
  type CodexCredential,
  credentialsSnapshot,
  type GoogleCloudCredential,
  type GoogleOauthTokens,
  isBedrockSsoCredential,
  isCodexApiKeyCredential,
  isGoogleCloudApiKeyCredential,
  isOpenCodeGoApiKeyCredential,
  isOpenCodeGoOAuthCredential,
  type OpenCodeGoCredential,
  resolveAnthropicSignIn,
  type ZaiCreds,
} from "@/kernel/storage/credentials.ts";

// Thinking/reasoning signatures are bound to the credential that produced
// them. The fingerprint below is the stable per-account identity used to
// stamp assistant turns and to gate signature replay at request-build time.
// It must stay stable across token refreshes (never derive from access or
// refresh tokens) and must never leak raw key material into session files.

function keyDigest(material: string | undefined): string {
  if (!material) return "";
  return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

/** The account an API key names: a short digest, never the key itself. */
export function apiKeyFingerprint(apiKey: string): string {
  return keyDigest(apiKey);
}

/** The account Z.AI credentials name: the signed-in user, else a digest of the key. */
export function zaiAccount(creds: ZaiCreds | undefined): string {
  return (
    creds?.user?.user_id ?? creds?.user?.email ?? keyDigest(creds?.apiKey ?? creds?.zcodeJwtToken)
  );
}

function firstEnv(...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = process.env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

function bedrockIdentity(credential: BedrockCredential): string {
  if ("apiKey" in credential) return `api-key:${keyDigest(credential.apiKey)}`;
  if (isBedrockSsoCredential(credential)) {
    return `sso:${keyDigest(`${credential.startUrl}\0${credential.accountId}\0${credential.roleName}`)}`;
  }
  return `access-key:${keyDigest(credential.accessKeyId)}`;
}

/** The account an Anthropic sign-in names: stable across renewals, never key material. */
export function anthropicSignInFingerprint(signIn: AnthropicSignIn | null): string {
  if (signIn?.lane === "api_key") {
    const { apiKey, workspaceId } = signIn.credential;
    return `api-key:${keyDigest(workspaceId ? `${apiKey}\0${workspaceId}` : apiKey)}`;
  }
  if (signIn?.lane === "bedrock") return `bedrock:${bedrockIdentity(signIn.credential)}`;
  return signIn?.lane === "oauth" ? (signIn.credential.accountUuid ?? "") : "";
}

/** What tells two Anthropic plans apart: a subscription's user beside its organization, else the fingerprint. */
export function anthropicAccountKey(signIn: AnthropicSignIn | null): string {
  if (signIn?.lane !== "oauth") return anthropicSignInFingerprint(signIn);
  const { accountUuid, organizationUuid } = signIn.credential;
  return accountUuid ? `${accountUuid}/${organizationUuid ?? ""}` : "";
}

/** The account a Codex credential names: the ChatGPT account, or a digest of a Platform key. */
export function codexAccount(credential: CodexCredential | undefined): string {
  if (isCodexApiKeyCredential(credential)) return `api-key:${keyDigest(credential.apiKey)}`;
  return credential?.accountId ?? "";
}

/** The account a Google Cloud credential names: the gcloud project and account, or a digest of a Gemini API key. */
export function googleCloudAccount(credential: GoogleCloudCredential): string {
  if (isGoogleCloudApiKeyCredential(credential)) return `api-key:${keyDigest(credential.apiKey)}`;
  return keyDigest(`${credential.project}\0${credential.account}`);
}

export function antigravityAccount(credential: GoogleOauthTokens | undefined): string {
  return credential?.email ?? credential?.projectId ?? "";
}

/** The account an OpenCode Go sign-in names: stable across token rotations, never raw key material. */
export function openCodeGoAccount(credential: OpenCodeGoCredential | undefined): string {
  if (isOpenCodeGoApiKeyCredential(credential)) return `api-key:${keyDigest(credential.apiKey)}`;
  if (!isOpenCodeGoOAuthCredential(credential)) return "";
  const account = credential.accountId ?? credential.accountEmail ?? "";
  if (account && credential.orgId) return `${account}:${credential.orgId}`;
  return account || credential.orgId || "";
}

export function accountFingerprint(provider: ProviderId): string {
  const bundle = credentialsSnapshot();
  switch (provider) {
    case "anthropic":
      return anthropicSignInFingerprint(resolveAnthropicSignIn(bundle));
    case "codex":
      return codexAccount(bundle.codex);
    case "xai": {
      return bundle.xai?.accountId ?? "";
    }
    case "aws-bedrock":
      return bundle["aws-bedrock"] ? `bedrock:${bedrockIdentity(bundle["aws-bedrock"])}` : "";
    case "google-cloud": {
      const entry = bundle["google-cloud"];
      return entry ? googleCloudAccount(entry) : "";
    }
    case "antigravity":
      return antigravityAccount(bundle.antigravity);
    // Env-first for api-key providers — mirrors makeApiKeyAuth.currentApiKey,
    // so the fingerprint always names the credential that signs the request.
    case "deepseek":
      return keyDigest(
        firstEnv("OTHERSIDE_DEEPSEEK_API_KEY", "DEEPSEEK_API_KEY") ?? bundle.deepseek?.apiKey,
      );
    case "kimi":
      return keyDigest(firstEnv("OTHERSIDE_KIMI_API_KEY", "KIMI_API_KEY") ?? bundle.kimi?.apiKey);
    case "minimax":
      return keyDigest(
        firstEnv("OTHERSIDE_MINIMAX_API_KEY", "MINIMAX_API_KEY") ?? bundle.minimax?.apiKey,
      );
    case "zai":
      return zaiAccount(bundle.zai);
    case "opencode-go": {
      const envKey = firstEnv("OTHERSIDE_OPENCODE_GO_API_KEY", "OPENCODE_API_KEY");
      if (envKey) return `api-key:${keyDigest(envKey)}`;
      return openCodeGoAccount(bundle["opencode-go"]);
    }
    case "openai":
      return keyDigest(
        firstEnv("OTHERSIDE_OPENAI_API_KEY", "OPENAI_API_KEY") ?? bundle.openai?.apiKey,
      );
    default:
      return "";
  }
}

/** The account id a subscription sign-in names on the wire; empty for a key or Bedrock. */
export function anthropicAccountUuid(signIn: AnthropicSignIn | null): string {
  return signIn?.lane === "oauth" ? (signIn.credential.accountUuid ?? "") : "";
}

// Strict equality with unknown treated as its own identity: two unknowns
// match (a credential with no resolvable identity must keep replaying its own
// live-turn thinking — dropping it breaks tool loops), while an unstamped
// legacy block never matches a known current account and still drops.
export function sameAccountFingerprint(
  producedAccount: string | undefined,
  currentAccount: string | undefined,
): boolean {
  return (producedAccount ?? "") === (currentAccount ?? "");
}

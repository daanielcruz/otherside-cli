import { mkdirSync, readFileSync, type Stats, statSync } from "node:fs";
import { dirname } from "node:path";
import { withFileLock } from "@/kernel/std/fs/file-lock.ts";
import { credentialsPath } from "@/kernel/std/fs/paths.ts";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";
import { isEnvTruthy } from "@/kernel/std/proc/env.ts";
import {
  canonicalProviderKeys,
  LEGACY_ZAI_ID,
  type ProviderId,
} from "@/kernel/std/types/provider-ids.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

export { credentialsPath };

export interface AnthropicTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes?: string[];
  subscriptionType?: string;
  rateLimitTier?: string;
  accountEmail?: string;
  accountUuid?: string;
  organizationName?: string;
  organizationUuid?: string;
}

export interface AnthropicApiKeyCreds {
  apiKey: string;
  workspaceId?: string;
}

export type AnthropicCredential = AnthropicTokens | AnthropicApiKeyCreds;

export function isAnthropicWorkspaceId(value: string): boolean {
  return value.length > 0 && !/[^\x21-\x7e]/.test(value);
}

export function isAnthropicOAuthCredential(credential: unknown): credential is AnthropicTokens {
  return (
    typeof credential === "object" &&
    credential !== null &&
    !("apiKey" in credential) &&
    "accessToken" in credential &&
    typeof credential.accessToken === "string" &&
    !!credential.accessToken &&
    "refreshToken" in credential &&
    typeof credential.refreshToken === "string" &&
    "expiresAt" in credential &&
    typeof credential.expiresAt === "number"
  );
}

function resolveAnthropicCredential(
  stored: AnthropicCredential | null | undefined,
): AnthropicCredential | null {
  const environmentKey =
    process.env.OTHERSIDE_ANTHROPIC_API_KEY?.trim() || process.env.ANTHROPIC_API_KEY?.trim();
  const storedKey = stored && "apiKey" in stored ? stored : null;
  const apiKey = environmentKey || storedKey?.apiKey.trim();
  if (!apiKey) return isAnthropicOAuthCredential(stored) ? stored : null;
  const workspaceId =
    process.env.OTHERSIDE_ANTHROPIC_WORKSPACE_ID?.trim() ||
    process.env.ANTHROPIC_WORKSPACE_ID?.trim() ||
    (!environmentKey ? storedKey?.workspaceId?.trim() : undefined);
  return { apiKey, ...(workspaceId ? { workspaceId } : {}) };
}

export interface BedrockApiKeyCredential {
  apiKey: string;
  region: string;
}

export interface BedrockAccessKeyCredential {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
}

/** An IAM Identity Center sign-in: role credentials are fetched from it on demand and never stored. */
export interface BedrockSsoCredential {
  startUrl: string;
  ssoRegion: string;
  region: string;
  accountId: string;
  roleName: string;
  clientId: string;
  clientSecret: string;
  clientSecretExpiresAt: number;
  accessToken: string;
  accessTokenExpiresAt: number;
  refreshToken?: string;
}

export type BedrockCredential =
  | BedrockApiKeyCredential
  | BedrockAccessKeyCredential
  | BedrockSsoCredential;

export function isBedrockSsoCredential(
  credential: BedrockCredential | null | undefined,
): credential is BedrockSsoCredential {
  return !!credential && "startUrl" in credential;
}

export const BEDROCK_DEFAULT_REGION = "us-east-1";

export function bedrockEnvironmentRegion(): string {
  return (
    process.env.AWS_REGION?.trim() ||
    process.env.AWS_DEFAULT_REGION?.trim() ||
    BEDROCK_DEFAULT_REGION
  );
}

export function isUsableBedrockCredential(
  credential: BedrockCredential | null | undefined,
): credential is BedrockCredential {
  if (!credential) return false;
  if ("apiKey" in credential) return credential.apiKey.trim().length > 0;
  if (isBedrockSsoCredential(credential)) return credential.accessToken.length > 0;
  return credential.accessKeyId.trim().length > 0 && credential.secretAccessKey.trim().length > 0;
}

/**
 * The credential a Bedrock request signs with. A Bedrock API key in the
 * environment wins, then the stored credential; the generic AWS key variables
 * come last because they are ambient on many developer machines.
 */
export function resolveBedrockCredential(
  stored: BedrockCredential | null | undefined,
): BedrockCredential | null {
  const environmentKey = process.env.AWS_BEARER_TOKEN_BEDROCK?.trim();
  if (environmentKey) return { apiKey: environmentKey, region: bedrockEnvironmentRegion() };
  if (stored && isUsableBedrockCredential(stored)) return stored;
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY?.trim();
  if (!accessKeyId || !secretAccessKey) return null;
  const sessionToken = process.env.AWS_SESSION_TOKEN?.trim();
  return {
    accessKeyId,
    secretAccessKey,
    ...(sessionToken ? { sessionToken } : {}),
    region: bedrockEnvironmentRegion(),
  };
}

export type AnthropicSignIn =
  | { lane: "oauth"; credential: AnthropicTokens }
  | { lane: "api_key"; credential: AnthropicApiKeyCreds }
  | { lane: "bedrock"; credential: BedrockCredential };

export type AnthropicLane = AnthropicSignIn["lane"];

/** `OTHERSIDE_USE_BEDROCK` decides for this process when it is set; otherwise the stored selection does. */
export function anthropicBedrockSelected(bundle: CredentialsBundle | null): boolean {
  const override = process.env.OTHERSIDE_USE_BEDROCK;
  if (override !== undefined) return isEnvTruthy(override);
  return bundle?.anthropicSignIn === "bedrock";
}

/**
 * The Anthropic sign-in requests use and the credential they sign with. Only
 * the selected lane's credentials count: a Bedrock selection never falls back
 * to a direct credential, and a direct one never reads the AWS environment.
 */
export function resolveAnthropicSignIn(bundle: CredentialsBundle | null): AnthropicSignIn | null {
  if (anthropicBedrockSelected(bundle)) {
    const credential = resolveBedrockCredential(bundle?.anthropicBedrock);
    return credential ? { lane: "bedrock", credential } : null;
  }
  const credential = resolveAnthropicCredential(bundle?.anthropic);
  if (!credential) return null;
  return "apiKey" in credential ? { lane: "api_key", credential } : { lane: "oauth", credential };
}

/** The Anthropic sign-ins whose credentials are stored, in use or not; the environment adds none. */
export function storedAnthropicSignIns(bundle: CredentialsBundle | null): AnthropicSignIn[] {
  const signIns: AnthropicSignIn[] = [];
  const direct = bundle?.anthropic;
  if (direct && "apiKey" in direct) {
    if (direct.apiKey.trim()) signIns.push({ lane: "api_key", credential: direct });
  } else if (isAnthropicOAuthCredential(direct)) {
    signIns.push({ lane: "oauth", credential: direct });
  }
  const bedrock = bundle?.anthropicBedrock;
  if (bedrock && isUsableBedrockCredential(bedrock)) {
    signIns.push({ lane: "bedrock", credential: bedrock });
  }
  return signIns;
}

export interface CodexTokens {
  accessToken: string;
  refreshToken: string;
  idToken?: string;
  accountId?: string;
  expiresAt: number;
  scopes?: string[];
  installationId?: string;
  windowId?: string;
}

/** An OpenAI Platform API key: it never renews, and it keeps the installation identity. */
export interface CodexApiKeyCreds {
  apiKey: string;
  /** The model ids the Platform listed for the key when it was saved. */
  models?: string[];
  installationId?: string;
  windowId?: string;
}

/** The Codex sign-in: ChatGPT tokens or a Platform key, never both. */
export type CodexCredential = CodexTokens | CodexApiKeyCreds;

export function isCodexApiKeyCredential(credential: unknown): credential is CodexApiKeyCreds {
  return (
    typeof credential === "object" &&
    credential !== null &&
    "apiKey" in credential &&
    typeof credential.apiKey === "string" &&
    credential.apiKey.trim().length > 0
  );
}

/** Whether the stored Codex credential can sign a request: tokens with an access token, or a key. */
function isUsableCodexCredential(credential: CodexCredential | undefined): boolean {
  if (isCodexApiKeyCredential(credential)) return true;
  return Boolean(credential && "accessToken" in credential && credential.accessToken);
}

export interface XaiTokens {
  accessToken: string;
  refreshToken: string;
  idToken?: string;
  accountId?: string;
  expiresAt: number;
  scopes?: string[];
}

export interface KimiCreds {
  apiKey: string;
}

export interface DeepseekCreds {
  apiKey: string;
}

export interface MinimaxCreds {
  apiKey: string;
  plan?: string;
}

export interface ZaiUserInfo {
  user_id?: string;
  email?: string;
  avatar?: string;
  name?: string;
}

export interface ZaiCreds {
  zcodeJwtToken?: string;
  zaiAccessToken?: string;
  user?: ZaiUserInfo;
  expiresAt?: number;
  plan?: string;
  apiKey?: string;
}

export interface GoogleOauthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes?: string[];
  email?: string;
  projectId?: string;
  idToken?: string;
}

export interface OpenAiCustomCreds {
  apiKey: string;
  baseUrl: string;
  model?: string;
  contextWindow?: number;
  outputTokenLimit?: number;
}

/** The gcloud sign-in: requests are billed to a project and signed with the account's gcloud token. */
export interface GoogleCloudProjectCreds {
  project: string;
  account: string;
}

/** A Gemini API key from Google AI Studio: it never renews and names no project or account. */
export interface GoogleCloudApiKeyCreds {
  apiKey: string;
}

/** The Google Cloud sign-in: a gcloud project or a Gemini API key, never both. */
export type GoogleCloudCredential = GoogleCloudProjectCreds | GoogleCloudApiKeyCreds;

export function isGoogleCloudApiKeyCredential(
  credential: unknown,
): credential is GoogleCloudApiKeyCreds {
  return (
    typeof credential === "object" &&
    credential !== null &&
    "apiKey" in credential &&
    typeof credential.apiKey === "string" &&
    credential.apiKey.trim().length > 0
  );
}

/** A credential stored before the key sign-in existed has no method marker and is a project one. */
function isGoogleCloudProjectCredential(
  credential: unknown,
): credential is GoogleCloudProjectCreds {
  return (
    typeof credential === "object" &&
    credential !== null &&
    "project" in credential &&
    "account" in credential &&
    typeof credential.project === "string" &&
    typeof credential.account === "string" &&
    credential.project.trim().length > 0 &&
    credential.account.trim().length > 0
  );
}

export function isUsableGoogleCloudCredential(
  credential: unknown,
): credential is GoogleCloudCredential {
  return isGoogleCloudApiKeyCredential(credential) || isGoogleCloudProjectCredential(credential);
}

export interface OpenCodeGoTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  orgId?: string;
  orgName?: string;
  accountId?: string;
  accountEmail?: string;
}

export interface OpenCodeGoApiKeyCreds {
  apiKey: string;
}

/** The OpenCode Go sign-in: console OAuth tokens or an API key, never both. */
export type OpenCodeGoCredential = OpenCodeGoTokens | OpenCodeGoApiKeyCreds;

export function isOpenCodeGoApiKeyCredential(
  credential: unknown,
): credential is OpenCodeGoApiKeyCreds {
  return (
    typeof credential === "object" &&
    credential !== null &&
    "apiKey" in credential &&
    typeof credential.apiKey === "string" &&
    credential.apiKey.trim().length > 0
  );
}

export function isOpenCodeGoOAuthCredential(credential: unknown): credential is OpenCodeGoTokens {
  return (
    typeof credential === "object" &&
    credential !== null &&
    !("apiKey" in credential) &&
    "accessToken" in credential &&
    typeof credential.accessToken === "string" &&
    credential.accessToken.length > 0 &&
    "refreshToken" in credential &&
    typeof credential.refreshToken === "string" &&
    "expiresAt" in credential &&
    typeof credential.expiresAt === "number"
  );
}

export function isUsableOpenCodeGoCredential(
  credential: unknown,
): credential is OpenCodeGoCredential {
  return isOpenCodeGoApiKeyCredential(credential) || isOpenCodeGoOAuthCredential(credential);
}

export interface CredentialsBundle {
  anthropic?: AnthropicCredential;
  anthropicBedrock?: BedrockCredential;
  /** The Anthropic sign-in requests use; absent means the direct credential in `anthropic`. */
  anthropicSignIn?: "bedrock";
  codex?: CodexCredential;
  xai?: XaiTokens;
  deepseek?: DeepseekCreds;
  kimi?: KimiCreds;
  minimax?: MinimaxCreds;
  zai?: ZaiCreds;
  antigravity?: GoogleOauthTokens;
  openai?: OpenAiCustomCreds;
  "opencode-go"?: OpenCodeGoCredential;
  "google-cloud"?: GoogleCloudCredential;
  "aws-bedrock"?: BedrockCredential;
  /** Extra sign-ins by provider and id; read only through `extra-sign-ins.ts`. */
  extraSignIns?: unknown;
}

export type ProviderSlug = Exclude<
  keyof CredentialsBundle,
  "anthropicBedrock" | "anthropicSignIn" | "extraSignIns"
>;

/** A key a credential is stored under: a provider slug, or the Anthropic Bedrock sign-in. */
type CredentialSlug = ProviderSlug | "anthropicBedrock";
type CredentialChangeListener = (provider: ProviderSlug) => void;

const credentialChangeListeners = new Set<CredentialChangeListener>();

export function subscribeCredentialChanges(listener: CredentialChangeListener): () => void {
  credentialChangeListeners.add(listener);
  return () => credentialChangeListeners.delete(listener);
}

function notifyCredentialChange(provider: ProviderSlug): void {
  for (const listener of credentialChangeListeners) listener(provider);
}

export function hasCredential(bundle: CredentialsBundle | null, slug: ProviderSlug): boolean {
  if (!bundle) return false;
  if (slug === "anthropic") {
    if (anthropicBedrockSelected(bundle)) return isUsableBedrockCredential(bundle.anthropicBedrock);
    const credential = bundle.anthropic;
    return (
      isAnthropicOAuthCredential(credential) ||
      !!(credential && "apiKey" in credential && credential.apiKey.trim())
    );
  }
  if (slug === "zai") return !!(bundle.zai?.apiKey?.trim() || bundle.zai?.zcodeJwtToken?.trim());
  if (slug === "codex") return isUsableCodexCredential(bundle.codex);
  if (slug === "opencode-go") return isUsableOpenCodeGoCredential(bundle["opencode-go"]);
  if (slug === "google-cloud") return isUsableGoogleCloudCredential(bundle["google-cloud"]);
  if (slug === "aws-bedrock") return isUsableBedrockCredential(bundle["aws-bedrock"]);
  return Boolean(bundle[slug]);
}

export function hasConfiguredCredential(
  bundle: CredentialsBundle | null,
  slug: ProviderSlug,
): boolean {
  if (slug === "anthropic") return !!resolveAnthropicSignIn(bundle);
  if (hasCredential(bundle, slug)) return true;
  if (slug === "deepseek") return hasNonEmptyEnv("OTHERSIDE_DEEPSEEK_API_KEY", "DEEPSEEK_API_KEY");
  if (slug === "kimi") return hasNonEmptyEnv("OTHERSIDE_KIMI_API_KEY", "KIMI_API_KEY");
  if (slug === "minimax") return hasNonEmptyEnv("OTHERSIDE_MINIMAX_API_KEY", "MINIMAX_API_KEY");
  if (slug === "opencode-go") {
    return hasNonEmptyEnv("OTHERSIDE_OPENCODE_GO_API_KEY", "OPENCODE_API_KEY");
  }
  if (slug === "zai") return hasCredential(bundle, slug);
  if (slug === "openai") {
    return hasNonEmptyEnv(
      "OTHERSIDE_OPENAI_API_KEY",
      "OPENAI_API_KEY",
      "OTHERSIDE_OPENAI_BASE_URL",
    );
  }
  return false;
}

/**
 * Where each provider's stored credential lives. Exhaustive over the provider
 * set so a provider can never silently drop out of storage-backed surfaces.
 */
const CREDENTIAL_SLUG_BY_PROVIDER: Record<ProviderId, ProviderSlug> = {
  anthropic: "anthropic",
  antigravity: "antigravity",
  codex: "codex",
  deepseek: "deepseek",
  xai: "xai",
  kimi: "kimi",
  minimax: "minimax",
  zai: "zai",
  openai: "openai",
  "opencode-go": "opencode-go",
  "google-cloud": "google-cloud",
  "aws-bedrock": "aws-bedrock",
};

export function credentialSlugFor(provider: ProviderId): ProviderSlug {
  return CREDENTIAL_SLUG_BY_PROVIDER[provider];
}

/** Whether a provider is configured for use, from the store or the environment. */
export function hasConfiguredProviderCredential(
  bundle: CredentialsBundle | null,
  provider: ProviderId,
): boolean {
  return hasConfiguredCredential(bundle, credentialSlugFor(provider));
}

function hasNonEmptyEnv(...keys: string[]): boolean {
  return keys.some((key) => (process.env[key]?.trim() ?? "").length > 0);
}

export function hasCredentialSync(slug: ProviderSlug): boolean {
  const all = credentialsSnapshot();
  if (slug === "xai") return Boolean(all.xai?.accessToken);
  if (slug === "antigravity") return Boolean(all.antigravity?.accessToken);
  return hasCredential(all, slug);
}

export function hasCodexCredentialSync(): boolean {
  return hasCredentialSync("codex");
}

export const PROVIDER_FALLBACK_ORDER: ProviderSlug[] = [
  "anthropic",
  "codex",
  "xai",
  "kimi",
  "deepseek",
  "minimax",
  "zai",
  "opencode-go",
  "openai",
];

export function firstLoggedProvider(
  bundle: CredentialsBundle | null,
  exclude?: ProviderSlug,
): ProviderSlug | null {
  if (!bundle) return null;
  for (const slug of PROVIDER_FALLBACK_ORDER) {
    if (slug === exclude) continue;
    if (hasCredential(bundle, slug)) return slug;
  }
  return null;
}

function decodedBundle(stored: unknown): CredentialsBundle {
  if (!isRecord(stored)) return {};
  const bundle = canonicalProviderKeys(stored);
  if (!isRecord(bundle.extraSignIns)) return bundle;
  return { ...bundle, extraSignIns: canonicalProviderKeys(bundle.extraSignIns) };
}

// An unrelated save must not migrate a sign-in out from under another running client.
function preserveStorageKey(
  stored: Record<string, unknown>,
  updated: Record<string, unknown>,
): void {
  if (!Object.hasOwn(stored, LEGACY_ZAI_ID)) return;
  if (Object.hasOwn(stored, "zai")) {
    updated[LEGACY_ZAI_ID] = stored[LEGACY_ZAI_ID];
  } else if (Object.hasOwn(updated, "zai")) {
    updated[LEGACY_ZAI_ID] = updated.zai;
    delete updated.zai;
  }
}

export async function loadAll(): Promise<CredentialsBundle> {
  return decodedBundle(await loadBundle(credentialsPath()));
}

interface SnapshotEntry {
  path: string;
  ino: number;
  mtimeMs: number;
  size: number;
  bundle: CredentialsBundle;
}

let snapshot: SnapshotEntry | null = null;

/**
 * The stored bundle for synchronous readers, re-read only when the file
 * changes. Callers share the returned object and must not mutate it.
 */
export function credentialsSnapshot(): CredentialsBundle {
  const path = credentialsPath();
  let stat: Stats;
  try {
    stat = statSync(path);
  } catch {
    snapshot = null;
    return {};
  }
  if (
    snapshot &&
    snapshot.path === path &&
    snapshot.ino === stat.ino &&
    snapshot.mtimeMs === stat.mtimeMs &&
    snapshot.size === stat.size
  ) {
    return snapshot.bundle;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const bundle = decodedBundle(parsed);
  snapshot = { path, ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, bundle };
  return bundle;
}

async function loadBundle(path: string): Promise<Record<string, unknown>> {
  const file = Bun.file(path);
  if (!(await file.exists())) return {};
  try {
    const stored: unknown = await file.json();
    return isRecord(stored) ? stored : {};
  } catch {
    return {};
  }
}

export async function loadFor<S extends CredentialSlug>(
  slug: S,
): Promise<CredentialsBundle[S] | null> {
  return (await loadAll())[slug] || null;
}

/** Applies `change` to the stored bundle under the file lock; `change` says whether anything changed. */
export async function updateStoredBundle(
  change: (all: CredentialsBundle) => boolean,
  notify: ProviderSlug,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const path = credentialsPath();
  mkdirSync(dirname(path), { recursive: true });
  await withFileLock(path, async () => {
    signal?.throwIfAborted();
    const stored = await loadBundle(path);
    const all = decodedBundle(stored);
    signal?.throwIfAborted();
    const changed = change(all);
    const serialized = { ...all };
    preserveStorageKey(stored, serialized);
    if (isRecord(stored.extraSignIns) && isRecord(serialized.extraSignIns)) {
      preserveStorageKey(stored.extraSignIns, serialized.extraSignIns);
    }
    atomicWriteFileSync(path, JSON.stringify(serialized, null, 2), 0o600);
    if (changed) notifyCredentialChange(notify);
  });
}

function storeEntry<S extends CredentialSlug>(
  all: CredentialsBundle,
  slug: S,
  value: CredentialsBundle[S],
): boolean {
  const changed = JSON.stringify(all[slug]) !== JSON.stringify(value);
  all[slug] = value;
  return changed;
}

/** Stores a credential without changing which sign-in is in use: token renewals write through here. */
export function saveFor<S extends CredentialSlug>(
  slug: S,
  value: CredentialsBundle[S],
  signal?: AbortSignal,
): Promise<void> {
  const notify: ProviderSlug = slug === "anthropicBedrock" ? "anthropic" : (slug as ProviderSlug);
  return updateStoredBundle((all) => storeEntry(all, slug, value), notify, signal);
}

/** Stores a completed interactive Anthropic sign-in and makes it the one requests use. */
export function saveAnthropicSignIn(signIn: AnthropicSignIn, signal?: AbortSignal): Promise<void> {
  return updateStoredBundle(
    (all) => {
      const stored =
        signIn.lane === "bedrock"
          ? storeEntry(all, "anthropicBedrock", signIn.credential)
          : storeEntry(all, "anthropic", signIn.credential);
      const selected = signIn.lane === "bedrock" ? "bedrock" : undefined;
      const switched = all.anthropicSignIn !== selected;
      if (selected) all.anthropicSignIn = selected;
      else delete all.anthropicSignIn;
      return stored || switched;
    },
    "anthropic",
    signal,
  );
}

/**
 * Stores a Platform key as the Codex sign-in. It replaces ChatGPT tokens, and
 * the installation identity already stored is kept; `freshInstall` fills a missing one.
 */
export function saveCodexApiKey(
  credential: Pick<CodexApiKeyCreds, "apiKey" | "models">,
  freshInstall: { installationId: string; windowId: string },
  signal?: AbortSignal,
): Promise<void> {
  return updateStoredBundle(
    (all) =>
      storeEntry(all, "codex", {
        ...credential,
        installationId: all.codex?.installationId ?? freshInstall.installationId,
        windowId: all.codex?.windowId ?? freshInstall.windowId,
      }),
    "codex",
    signal,
  );
}

/** Puts a stored Anthropic sign-in back in use: Bedrock, or the direct credential. */
export function selectAnthropicSignIn(lane: AnthropicLane): Promise<void> {
  return updateStoredBundle((all) => {
    const selected = lane === "bedrock" ? "bedrock" : undefined;
    if (all.anthropicSignIn === selected) return false;
    if (selected) all.anthropicSignIn = selected;
    else delete all.anthropicSignIn;
    return true;
  }, "anthropic");
}

const SIGN_IN_KEYS: Partial<Record<ProviderSlug, readonly (keyof CredentialsBundle)[]>> = {
  anthropic: ["anthropic", "anthropicBedrock", "anthropicSignIn"],
};

function signInKeys(slug: ProviderSlug): readonly (keyof CredentialsBundle)[] {
  return SIGN_IN_KEYS[slug] ?? [slug];
}

/** Whether signing out of `slug` has anything stored to remove. */
export function hasStoredSignIn(bundle: CredentialsBundle, slug: ProviderSlug): boolean {
  return signInKeys(slug).some((key) => Boolean(bundle[key]));
}

export function deleteFor(slug: ProviderSlug): Promise<void> {
  return updateStoredBundle((all) => {
    const keys = signInKeys(slug);
    const changed = keys.some((key) => all[key] !== undefined);
    for (const key of keys) delete all[key];
    return changed;
  }, slug);
}

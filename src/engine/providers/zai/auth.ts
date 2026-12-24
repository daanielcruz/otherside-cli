import { markExtraSignInExpired } from "@/engine/accounts/extra-sign-in-support.ts";
import {
  resolveSessionSignIn,
  type SessionSignIn,
  type SessionSignInRef,
  SessionSignInStop,
  STANDARD_SIGN_IN,
} from "@/engine/accounts/session-sign-in.ts";
import { notSignedInMessage, signInGuidance } from "@/engine/accounts/sign-in-guidance.ts";
import type { AuthCredentials, AuthStrategy } from "@/engine/contract/types.ts";
import { signInConnectionInit } from "@/engine/providers/_shared/connection.ts";
import { openBrowser } from "@/kernel/std/browser.ts";
import { loadAll, loadFor, saveFor, type ZaiCreds } from "@/kernel/storage/credentials.ts";
import { readExtraSignIn } from "@/kernel/storage/extra-sign-ins.ts";
import {
  ZAI_API_KEY_NAME,
  ZAI_BIZ_API_KEYS_BASE,
  ZAI_BIZ_CUSTOMER_URL,
  ZAI_BIZ_LOGIN_URL,
  ZCODE_AUTH_REFRESH_MARGIN_MS,
} from "./fingerprint.ts";
import {
  beginZaiOAuth,
  type ZaiOAuthFlowHandle,
  type ZaiOAuthReadyPayload,
} from "./oauth-polling.ts";

export type ZaiLoginHandle = ZaiOAuthFlowHandle<ZaiCreds>;

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const segment = jwt.split(".")[1];
  if (!segment) return null;
  const padded = segment + "=".repeat((4 - (segment.length % 4)) % 4);
  try {
    const normalized = padded.replace(/-/g, "+").replace(/_/g, "/");
    const payload: unknown = JSON.parse(Buffer.from(normalized, "base64").toString("utf8"));
    return isRecord(payload) ? payload : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function jwtExpiresAt(jwt: string): number | undefined {
  const exp = decodeJwtPayload(jwt)?.exp;
  if (typeof exp !== "number" || !Number.isFinite(exp)) return undefined;
  return Math.floor(exp) * 1000;
}

function withExpiry(creds: ZaiCreds): ZaiCreds {
  const expiresAt =
    creds.expiresAt ?? (creds.zaiAccessToken ? jwtExpiresAt(creds.zaiAccessToken) : undefined);
  return expiresAt ? { ...creds, expiresAt } : creds;
}

function isExpired(creds: ZaiCreds): boolean {
  if (creds.apiKey?.trim()) return false;
  return !!creds.expiresAt && creds.expiresAt - ZCODE_AUTH_REFRESH_MARGIN_MS <= Date.now();
}

async function saveZaiCreds(creds: ZaiCreds, signal?: AbortSignal): Promise<ZaiCreds> {
  const next = withExpiry(creds);
  await saveFor("zai", next, signal);
  return next;
}

async function responseData(response: Response, operation: string): Promise<unknown> {
  if (!response.ok) throw new Error(`zai ${operation} failed (HTTP ${response.status})`);
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`zai ${operation} returned invalid JSON`);
  }
  if (!isRecord(payload)) throw new Error(`zai ${operation} returned invalid data`);
  if (
    payload.success === false ||
    (payload.code != null && !["0", "200"].includes(String(payload.code)))
  ) {
    throw new Error(`zai ${operation} was rejected`);
  }
  return payload.data;
}

async function bizLogin(zaiAccessToken: string, signal?: AbortSignal): Promise<string> {
  const response = await fetch(ZAI_BIZ_LOGIN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: zaiAccessToken }),
    ...(signal ? { signal } : {}),
  });
  const data = await responseData(response, "business login");
  const token = isRecord(data) ? (data.access_token ?? data.accessToken) : undefined;
  if (typeof token !== "string" || !token.trim()) {
    throw new Error("zai business login returned no access token");
  }
  return token.trim().replace(/^Bearer\s+/i, "");
}

async function resolveOrgProject(
  bizToken: string,
  signal?: AbortSignal,
): Promise<{ orgId: string; projectId: string }> {
  const response = await fetch(ZAI_BIZ_CUSTOMER_URL, {
    headers: { Authorization: bizToken, "Content-Type": "application/json" },
    ...(signal ? { signal } : {}),
  });
  const data = await responseData(response, "customer lookup");
  const organizations: unknown[] =
    isRecord(data) && Array.isArray(data.organizations) ? data.organizations : [];
  const organization =
    organizations.find(
      (item) =>
        isRecord(item) &&
        typeof item.organizationName === "string" &&
        item.organizationName.includes("默认机构"),
    ) ?? organizations[0];
  if (
    !isRecord(organization) ||
    typeof organization.organizationId !== "string" ||
    !organization.organizationId
  ) {
    throw new Error("zai customer lookup returned no organization");
  }
  const projects: unknown[] = Array.isArray(organization.projects) ? organization.projects : [];
  const project =
    projects.find(
      (item) =>
        isRecord(item) &&
        typeof item.projectName === "string" &&
        item.projectName.includes("默认项目"),
    ) ?? projects[0];
  if (!isRecord(project) || typeof project.projectId !== "string" || !project.projectId) {
    throw new Error("zai customer lookup returned no project");
  }
  return { orgId: organization.organizationId, projectId: project.projectId };
}

async function projectTokenUrl(bizToken: string, signal?: AbortSignal): Promise<string> {
  const project = await resolveOrgProject(bizToken, signal);
  const base = `${ZAI_BIZ_API_KEYS_BASE}/${encodeURIComponent(project.orgId)}/projects/${encodeURIComponent(project.projectId)}/api_keys`;
  const headers = { Authorization: `Bearer ${bizToken}`, "Content-Type": "application/json" };
  const listResponse = await fetch(base, { headers, signal: signal ?? null });
  const listed = await responseData(listResponse, "API key lookup");
  if (!Array.isArray(listed)) throw new Error("zai API key lookup returned invalid data");
  let entry: unknown = listed.find(
    (item: unknown) => isRecord(item) && item.name === ZAI_API_KEY_NAME,
  );
  if (!entry) {
    const response = await fetch(base, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: ZAI_API_KEY_NAME, usageScene: 1 }),
      signal: signal ?? null,
    });
    entry = await responseData(response, "API key creation");
  }
  if (!isRecord(entry) || typeof entry.apiKey !== "string" || !entry.apiKey.trim()) {
    throw new Error("zai API key lookup returned no key identifier");
  }
  return `${base}/${encodeURIComponent(entry.apiKey)}/access_tokens`;
}

interface ProjectAccess {
  token: string;
  refreshAt: number;
}

const projectAccess = new Map<string, Promise<ProjectAccess>>();

async function issueProjectAccess(bizToken: string, signal?: AbortSignal): Promise<ProjectAccess> {
  const url = await projectTokenUrl(bizToken, signal);
  const issuedAt = Date.now();
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${bizToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ clientType: "zcode", clientVersion: "0.0.0-dev" }),
    signal: signal ?? null,
  });
  const data = await responseData(response, "project authorization");
  if (isRecord(data) && data.enable === false) throw new Error("zai project access is disabled");
  if (
    !isRecord(data) ||
    data.tokenType !== "Bearer" ||
    typeof data.accessToken !== "string" ||
    !data.accessToken.trim() ||
    typeof data.expiresIn !== "number" ||
    !Number.isFinite(data.expiresIn) ||
    data.expiresIn <= 0
  ) {
    throw new Error("zai project authorization returned invalid data");
  }
  const lifetimeMs = data.expiresIn * 1000;
  return {
    token: data.accessToken.trim(),
    refreshAt: issuedAt + lifetimeMs - Math.min(120_000, lifetimeMs / 2),
  };
}

async function projectChatToken(bizToken: string, signal?: AbortSignal): Promise<string> {
  const key = new Bun.CryptoHasher("sha256").update(bizToken).digest("hex");
  const pending = projectAccess.get(key);
  if (pending) {
    const access = await pending;
    if (access.refreshAt > Date.now()) return access.token;
    if (projectAccess.get(key) !== pending) return projectChatToken(bizToken, signal);
  }
  const request = issueProjectAccess(bizToken, signal);
  projectAccess.set(key, request);
  try {
    return (await request).token;
  } catch (error) {
    projectAccess.delete(key);
    throw error;
  }
}

// Validate project access before saving the login, without persisting the short-lived token.
async function credsFromSignIn(
  payload: ZaiOAuthReadyPayload,
  signal: AbortSignal,
): Promise<ZaiCreds> {
  const zaiAccessToken = await bizLogin(payload.zai.access_token, signal);
  await projectChatToken(zaiAccessToken, signal);
  signal.throwIfAborted();
  return withExpiry({
    zcodeJwtToken: payload.token,
    zaiAccessToken,
    ...(payload.user ? { user: payload.user } : {}),
  });
}

export async function beginLogin(signal?: AbortSignal): Promise<ZaiLoginHandle> {
  return beginZaiOAuth(
    async (payload, signal) => saveZaiCreds(await credsFromSignIn(payload, signal), signal),
    { signal },
  );
}

/** The ZCode sign-in of an extra entry: its credentials go to `store` instead of the standard sign-in. */
export function beginExtraLogin(
  store: (creds: ZaiCreds, signal?: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
): Promise<ZaiLoginHandle> {
  return beginZaiOAuth(
    async (payload, signal) => {
      const creds = await credsFromSignIn(payload, signal);
      await store(creds, signal);
      return creds;
    },
    { signal },
  );
}

export async function login(): Promise<ZaiCreds> {
  const flow = await beginLogin();
  await openBrowser(flow.url);
  return flow.result;
}

interface ZaiCredsSlot {
  read(): Promise<ZaiCreds | null>;
  missing(): Error;
  expired(): Error;
}

const standardSlot: ZaiCredsSlot = {
  read: async () => (await loadFor("zai")) ?? null,
  missing: () => new Error(notSignedInMessage("zai")),
  expired: () => new Error(`zai login expired — ${signInGuidance("zai")}`),
};

function extraSlot(id: string): ZaiCredsSlot {
  const gone = () => new SessionSignInStop("gone", "zai", id);
  return {
    read: async () => {
      const entry = readExtraSignIn(await loadAll(), "zai", id);
      return entry && isZaiCreds(entry.credential) ? entry.credential : null;
    },
    missing: gone,
    expired: () => {
      markExtraSignInExpired("zai", id);
      return new SessionSignInStop("expired", "zai", id);
    },
  };
}

/** Whether a stored value has the shape of Z.AI credentials: a chat key or a ZCode sign-in. */
export function isZaiCreds(credential: unknown): credential is ZaiCreds {
  return (
    isRecord(credential) &&
    (typeof credential.apiKey === "string" || typeof credential.zcodeJwtToken === "string")
  );
}

/** The chat key a sign-in's requests sign with, resolved from its ZCode sign-in when it has none yet. */
export async function currentZaiChatCredential(
  signIn: SessionSignIn = STANDARD_SIGN_IN,
): Promise<string> {
  const slot = signIn.kind === "standard" ? standardSlot : extraSlot(signIn.entry.id);
  const creds = await slot.read();
  if (creds?.apiKey?.trim()) return creds.apiKey.trim();
  if (!creds?.zcodeJwtToken?.trim()) throw slot.missing();
  if (isExpired(creds)) throw slot.expired();
  if (creds.zaiAccessToken?.trim()) return projectChatToken(creds.zaiAccessToken);
  throw new Error("zai login has no chat API key — sign in again or use an API key");
}

/** How a request a session causes signs: with the chat key and connections of the session's sign-in. */
export async function zaiRequestSigning(
  ref: SessionSignInRef | null | undefined,
): Promise<{ signIn: SessionSignIn; chatCredential: string; connection: RequestInit }> {
  const signIn = resolveSessionSignIn(ref, "zai");
  return {
    signIn,
    chatCredential: await currentZaiChatCredential(signIn),
    connection: signInConnectionInit("zai", signIn),
  };
}

export const Auth: AuthStrategy = {
  async load(): Promise<AuthCredentials | null> {
    const creds = await loadFor("zai");
    if (creds?.apiKey?.trim() && !creds.zcodeJwtToken?.trim()) {
      return { kind: "api_key", raw: creds };
    }
    if (!creds?.zcodeJwtToken?.trim()) return null;
    return creds.expiresAt
      ? { kind: "oauth", expiresAt: creds.expiresAt, raw: creds }
      : { kind: "oauth", raw: creds };
  },
  async refresh(): Promise<AuthCredentials> {
    throw new Error(`zai oauth refresh is not available — ${signInGuidance("zai")}`);
  },
  isExpired(creds: AuthCredentials): boolean {
    return isExpired(creds.raw as ZaiCreds);
  },
};

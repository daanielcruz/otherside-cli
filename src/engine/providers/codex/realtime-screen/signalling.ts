import { providerEndpoint } from "@/devtools/config.ts";
import { resolveSessionSignIn, type SessionSignIn } from "@/engine/accounts/session-sign-in.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { currentRequestAuth } from "../auth.ts";
import { chatgptOnlyRefusal } from "../lane.ts";
import { refusalDetail } from "../refusal.ts";
import { postOverHttp2 } from "./session-post.ts";

const SESSION_CREATE_TIMEOUT_MS = 10_000;
const CLIENT_VERSION = "26.1217.1002610";
const CLIENT_USER_AGENT = "Skydive/1.0 (macOS) SkydiveEvents/1";
const SESSION_TYPE = "skydive";
const SESSION_MODEL = "sd-fast";
/** The data channel the session's events travel on: negotiated, id 0, empty label. */
export const EVENT_CHANNEL_ID = 0;
export const REALTIME_SCREEN_MODEL = SESSION_MODEL;
const FEATURE = "The realtime screen engine";

const COMPUTER = {
  timing: { sleep_mode: "relative", client_monotonic: true, client_action_freshness: true },
  reasoning_effort: "xhigh",
  command_extensions: ["confirm", "hangup"],
  keyboard: {
    symbolic_hotkeys: ["space_left", "space_right"],
    keys: [
      "f1",
      "f2",
      "f3",
      "f4",
      "f5",
      "f6",
      "f7",
      "f8",
      "f9",
      "f10",
      "f11",
      "f12",
      "f13",
      "f14",
      "f15",
      "f16",
      "f17",
      "f18",
      "f19",
      "f20",
      "help",
    ],
  },
  previews: ["label_text"],
  platform: "macos",
  drawing: { supported: ["ink", "annotations.clear"] },
  inspect: true,
} as const;

export class RealtimeScreenRefusal extends Error {}

function refused(detail: string): RealtimeScreenRefusal {
  return new RealtimeScreenRefusal(`ChatGPT refused the realtime screen session. ${detail}`);
}

export function realtimeScreenUrl(): string {
  return providerEndpoint("codex", "screenAgent", "https://chatgpt.com/realtime/sd");
}

export interface RealtimeScreenIdentity {
  accessToken: string;
  accountId: string;
}

/** Session create headers, in wire order, lowercase; they follow the HTTP/2 pseudo-headers. */
export function sessionCreateHeaders(
  identity: RealtimeScreenIdentity,
  body: string,
): Array<readonly [string, string]> {
  return [
    ["content-type", "application/json"],
    ["accept", "*/*"],
    ["authorization", `Bearer ${identity.accessToken}`],
    ["oai-client-version", CLIENT_VERSION],
    ["priority", "u=3"],
    ["accept-encoding", "gzip, deflate, br"],
    ["accept-language", "en-GB,en-US;q=0.9,en;q=0.8"],
    ["content-length", String(Buffer.byteLength(body))],
    ["user-agent", CLIENT_USER_AGENT],
    ["chatgpt-account-id", identity.accountId],
  ];
}

export interface StreamSize {
  width: number;
  height: number;
}

/** Fresh identities of one session: its history and the empty state's first update. */
export interface SessionIds {
  history: string;
  update: string;
}

function freshIds(): SessionIds {
  return { history: crypto.randomUUID().toUpperCase(), update: crypto.randomUUID() };
}

/** A new session with no history and an empty task state; the context declares the video size. */
export function sessionCreateBody(
  offer: string,
  { width, height }: StreamSize,
  ids: SessionIds = freshIds(),
): string {
  return JSON.stringify({
    session: {
      type: SESSION_TYPE,
      computer: COMPUTER,
      model: SESSION_MODEL,
      context: `Screen ${width}\u00d7${height}, inspect ${width}\u00d7${height}.\nDefault text1 SIZE=13.5\nDefault save folder: "~/Documents/Skydive"`,
      history: {
        number: 1,
        retention_days: 30,
        resume: false,
        remaining_items: 0,
        id: ids.history,
      },
      input: [],
      frame_telemetry: true,
      state_snapshot: {
        tasks: [],
        last_update_id: ids.update,
        revision: 0,
        version: 1,
        deferred_files: [],
        next_task_id: 1,
        files: [],
      },
    },
    transport: { sdp: offer, dcid: EVENT_CHANNEL_ID, type: "webrtc", instant_connect: true },
  });
}

/** The answer SDP of a created session, or null when the reply carries none. */
export function sessionAnswer(text: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || !isRecord(value.transport)) return null;
  const { type, sdp } = value.transport;
  return type === "webrtc" && typeof sdp === "string" && sdp.startsWith("v=0") ? sdp : null;
}

/** Credentials never appear in a refusal, even when the service echoes them. */
function scrubbed(text: string, identity: RealtimeScreenIdentity): string {
  return text
    .replaceAll(identity.accessToken, "[token]")
    .replaceAll(identity.accountId, "[account]");
}

async function identityFor(signIn: SessionSignIn): Promise<RealtimeScreenIdentity> {
  const auth = await currentRequestAuth(signIn);
  if (auth.kind === "api_key") throw new RealtimeScreenRefusal(chatgptOnlyRefusal(FEATURE));
  const { accessToken, accountId } = auth.tokens;
  if (!accountId) throw refused("The sign-in names no ChatGPT account.");
  return { accessToken, accountId };
}

export interface SessionCreateRequest {
  sessionId: string;
  offer: string;
  size: StreamSize;
  signal: AbortSignal;
}

/**
 * Creates a realtime screen session with the session's ChatGPT sign-in, renewed first when
 * it is about to expire, and returns the answer SDP. A refusal is final; nothing retries.
 */
export async function createRealtimeScreenSession(
  request: SessionCreateRequest,
  post = postOverHttp2,
): Promise<string> {
  const signIn = resolveSessionSignIn({ sessionId: request.sessionId }, "codex");
  const identity = await identityFor(signIn);
  const body = sessionCreateBody(request.offer, request.size);
  const { status, text } = await post(
    new URL(realtimeScreenUrl()),
    sessionCreateHeaders(identity, body),
    body,
    AbortSignal.any([request.signal, AbortSignal.timeout(SESSION_CREATE_TIMEOUT_MS)]),
  );
  if (status !== 201) throw refused(scrubbed(refusalDetail(status, text), identity));
  const answer = sessionAnswer(text);
  if (answer === null) throw refused("The session was created without a connection to join.");
  return answer;
}

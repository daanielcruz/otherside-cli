import { collectText, sendSizedRequest } from "@/engine/transport/http1-socket.ts";
import { checkAccountAccess, stopOnSuspension } from "./access.ts";
import { userAgent } from "./fingerprint.ts";
import { encodeRequestBody } from "./wire-json.ts";

/** A CodeAssist call's answer: the status, its headers, and the body as text. */
export interface CodeAssistReply {
  status: number;
  ok: boolean;
  headers: Map<string, string>;
  text: string;
}

export interface CodeAssistCall {
  url: string;
  accessToken: string;
  /** A JSON body for POST; absent, the call is a GET. */
  body?: Record<string, unknown>;
  signal?: AbortSignal;
}

// Every non-streaming CodeAssist call goes out over HTTP/1.1, with these headers in this order, the body sized up front.
// Content-Length sits right after User-Agent; Host leads, written by the transport.
const CONTENT_LENGTH_AT = 1;

/**
 * The connection pool every Cloud Code request of this process draws from: the
 * model stream and every CodeAssist call, whichever session sends them. The
 * transport keys a pool by host, proxy and authorization as well, so a
 * connection is only ever shared between requests of the same sign-in.
 */
export const CODE_ASSIST_CONNECTIONS = "code-assist";

export async function callCodeAssist(call: CodeAssistCall): Promise<CodeAssistReply> {
  call.signal?.throwIfAborted();
  const account = checkAccountAccess();
  const headerLines = [
    `User-Agent: ${userAgent()}`,
    `Authorization: Bearer ${call.accessToken}`,
    ...(call.body === undefined ? [] : ["Content-Type: application/json"]),
    "Accept-Encoding: gzip",
  ];
  const payload = Buffer.from(call.body === undefined ? "" : encodeRequestBody(call.body), "utf8");
  const res = await sendSizedRequest(
    {
      url: new URL(call.url),
      method: call.body === undefined ? "GET" : "POST",
      headerLines,
      payload,
      poolPartition: CODE_ASSIST_CONNECTIONS,
      ...(call.signal ? { abortSignal: call.signal } : {}),
    },
    CONTENT_LENGTH_AT,
  );
  const text = await collectText(res.body);
  const ok = res.status >= 200 && res.status < 300;
  if (!ok) stopOnSuspension(account, res.status, text);
  return {
    status: res.status,
    ok,
    headers: res.headers,
    text,
  };
}

/** Parses a reply's JSON body; a body that is not JSON reads as null. */
export function replyJson(reply: CodeAssistReply): unknown {
  try {
    return JSON.parse(reply.text);
  } catch {
    return null;
  }
}

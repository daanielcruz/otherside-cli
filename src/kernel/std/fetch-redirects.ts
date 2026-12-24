export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** How one redirect hop is taken: as sent, without the Authorization header, or not at all. */
export type RedirectDecision = "follow" | "drop-authorization" | "refuse";
export type RedirectRule = (from: URL, to: URL) => RedirectDecision;

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const SEE_OTHER = 303;

export class RedirectRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RedirectRefusedError";
  }
}

/**
 * Fetches with redirects handled here instead of by the runtime, so every hop is
 * judged by the caller's rule before any header or body is sent to it again.
 */
export async function fetchFollowingRedirects(options: {
  fetchImpl: FetchFn;
  url: string;
  init: RequestInit;
  rule: RedirectRule;
}): Promise<Response> {
  let current = new URL(options.url);
  let init: RequestInit = { ...options.init, redirect: "manual" };
  for (let hop = 0; ; hop++) {
    const response = await options.fetchImpl(current.toString(), init);
    const location = response.headers.get("Location");
    if (!REDIRECT_STATUSES.has(response.status) || location === null) return response;
    await discardBody(response);
    if (hop >= MAX_REDIRECTS) {
      throw new RedirectRefusedError(`too many redirects from ${current.origin}`);
    }
    const next = new URL(location, current);
    const decision = options.rule(current, next);
    if (decision === "refuse") {
      throw new RedirectRefusedError(`redirect from ${current.origin} to ${next.origin} refused`);
    }
    init = nextHopInit(init, response.status, decision);
    current = next;
  }
}

/** A 303, or a 301/302 answering a POST, repeats as a bodiless GET; 307/308 repeat as sent. */
function nextHopInit(init: RequestInit, status: number, decision: RedirectDecision): RequestInit {
  const headers = Object.fromEntries(new Headers(init.headers));
  if (decision === "drop-authorization") delete headers.authorization;
  const method = (init.method ?? "GET").toUpperCase();
  const becomesGet = status === SEE_OTHER ? method !== "HEAD" : status < 303 && method === "POST";
  if (!becomesGet) return { ...init, headers };
  delete headers["content-type"];
  const { body: _dropped, ...rest } = init;
  return { ...rest, method: "GET", headers };
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {}
}

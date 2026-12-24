import { oauthSuccessResponse } from "./oauth-success-page.ts";

interface CallbackResult {
  code: string;
  state: string;
}

type ParsedSubmission = { ok: true; code: string; state: string } | { ok: false; error: string };

export function parseSubmittedCallback(pasted: string, expectedState: string): ParsedSubmission {
  const trimmed = pasted.trim();
  let code = trimmed;
  let state = expectedState;
  const url = URL.parse(trimmed);
  // A bare code may contain a colon and would otherwise parse as a URL with an empty query.
  if (url?.protocol === "http:" || url?.protocol === "https:") {
    code = url.searchParams.get("code") ?? "";
    state = url.searchParams.get("state") ?? "";
  } else if (trimmed.includes("#")) {
    const separator = trimmed.indexOf("#");
    code = trimmed.slice(0, separator);
    state = trimmed.slice(separator + 1);
  }
  if (state !== expectedState) return { ok: false, error: "OAuth state mismatch." };
  if (!code) return { ok: false, error: "Missing authorization code." };
  return { ok: true, code, state };
}

export function listenForOAuthCallback(options: {
  providerLabel: string;
  callbackPath: string;
  ports: number[];
  state: string;
  signal: AbortSignal;
}) {
  options.signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<CallbackResult>();
  let consumed = false;
  // The browser is owed the page that says how its sign-in ended.
  let answersBrowser = false;
  let server: ReturnType<typeof Bun.serve> | undefined;
  const finish = (outcome: CallbackResult | Error): void => {
    if (consumed) return;
    consumed = true;
    options.signal.removeEventListener("abort", abort);
    server?.stop();
    if (outcome instanceof Error) reject(outcome);
    else resolve(outcome);
  };
  const abort = (): void => {
    finish(
      options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Sign-in cancelled."),
    );
    server?.stop(true);
  };
  for (const port of options.ports) {
    try {
      server = Bun.serve({
        port,
        hostname: "127.0.0.1",
        fetch(request) {
          const url = new URL(request.url);
          if (url.pathname !== options.callbackPath)
            return new Response("not found", { status: 404 });
          if (consumed) return new Response("Sign-in already finished.", { status: 409 });
          if (url.searchParams.get("state") !== options.state)
            return new Response("OAuth state mismatch.", { status: 400 });
          const code = url.searchParams.get("code");
          answersBrowser = true;
          if (url.searchParams.has("error") || !code) {
            finish(new Error("Authorization failed."));
            return new Response("Authorization failed.", { status: 400 });
          }
          finish({ code, state: options.state });
          return oauthSuccessResponse(options.providerLabel);
        },
      });
      break;
    } catch (error) {
      if (port === options.ports.at(-1)) throw error;
    }
  }
  if (!server || server.port === undefined)
    throw new Error("Could not start the sign-in callback listener.");
  options.signal.addEventListener("abort", abort, { once: true });
  return {
    port: server.port,
    result: promise,
    submitCode(pasted: string): void {
      if (consumed) return;
      const parsed = parseSubmittedCallback(pasted, options.state);
      if (!parsed.ok) finish(new Error(parsed.error));
      else finish({ code: parsed.code, state: parsed.state });
    },
    /** Frees the port at once; a response already on its way to the browser still arrives. */
    close(): void {
      server?.stop(!answersBrowser);
    },
  };
}

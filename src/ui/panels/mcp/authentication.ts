import { type McpAuthChallenge, startOAuthFlow } from "@/kernel/mcp/index.ts";
import { describeMcpError } from "@/kernel/mcp/oauth/errors.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { isInsertable } from "@/ui/chrome/key-input.ts";

/**
 * The screen shown while a sign-in is in flight. It exists only until the flow
 * settles: success and failure both leave it, so it never carries an outcome.
 */
export interface McpAuthState {
  serverName: string;
  /** The authorize URL once the flow has built it; empty while it is starting. */
  url: string;
  pasted: string;
  urlCopied?: boolean;
}

export type McpAuthOutcome = { kind: "saved" } | { kind: "failed"; message: string };

export function initialMcpAuthState(serverName: string): McpAuthState {
  return { serverName, url: "", pasted: "" };
}

export function handleMcpAuthKey(input: {
  key: KeyEventData;
  auth: McpAuthState | null;
  submit: ((input: string) => void) | null;
  setAuth: (auth: McpAuthState) => void;
  cancel: () => void;
}): void {
  const { key, auth, submit, setAuth, cancel } = input;
  if (!auth) return;

  if (key.name === "left") {
    cancel();
    return;
  }
  if (key.name === "return") {
    const pasted = auth.pasted.trim();
    if (pasted.length === 0 || !submit) return;
    submit(pasted);
    setAuth({ ...auth, pasted: "" });
    return;
  }
  if (key.name === "backspace" || key.name === "delete") {
    setAuth({ ...auth, pasted: auth.pasted.slice(0, -1) });
    return;
  }
  const sequence = key.sequence;
  if (auth.url && !key.ctrl && !key.meta && sequence !== undefined && isInsertable(sequence)) {
    setAuth({ ...auth, pasted: auth.pasted + sequence });
  }
}

export async function startMcpAuthentication(input: {
  serverName: string;
  baseUrl: string;
  scope: string | undefined;
  clientId?: string;
  callbackPort?: number;
  /** The challenge from the server's last 401, so the sign-in uses the metadata and scope it named. */
  challenge?: McpAuthChallenge;
  controller: AbortController;
  sequence: number;
  isCurrent: (sequence: number) => boolean;
  setSubmit: (submit: ((input: string) => void) | null) => void;
  setAuth: (auth: McpAuthState) => void;
  settle: (outcome: McpAuthOutcome) => void;
}): Promise<void> {
  const {
    serverName,
    baseUrl,
    scope,
    controller,
    sequence,
    isCurrent,
    setSubmit,
    setAuth,
    settle,
  } = input;
  try {
    const flow = await startOAuthFlow({
      serverName,
      baseUrl,
      abortSignal: controller.signal,
      ...(scope ? { scope } : {}),
      ...(input.clientId ? { clientId: input.clientId } : {}),
      ...(input.callbackPort ? { callbackPort: input.callbackPort } : {}),
      ...(input.challenge ? { challenge: input.challenge } : {}),
    });
    if (!isCurrent(sequence)) return;
    setSubmit(flow.submitCallbackUrl);
    setAuth({ ...initialMcpAuthState(serverName), url: flow.authUrl });

    const outcome = await flow.done;
    if (!isCurrent(sequence)) return;
    settle(
      outcome.kind === "saved"
        ? { kind: "saved" }
        : { kind: "failed", message: describeMcpError(serverName, outcome.reason) },
    );
  } catch (error) {
    if (!isCurrent(sequence)) return;
    settle({ kind: "failed", message: describeMcpError(serverName, error) });
  }
}

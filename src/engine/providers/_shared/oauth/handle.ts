import { LOGIN_TIMEOUT_MS } from "@/engine/contract/login.ts";
import { generatePkce } from "@/engine/providers/_shared/pkce.ts";
import { listenForOAuthCallback } from "@/kernel/std/oauth-callback.ts";

export { parseSubmittedCallback } from "@/kernel/std/oauth-callback.ts";

export interface ExchangeArgs {
  code: string;
  verifier: string;
  state: string;
  redirectUri: string;
  port: number;
  signal: AbortSignal;
}

export interface AuthorizeUrlArgs {
  challenge: string;
  state: string;
  redirectUri: string;
  port: number;
}

export interface PkceFlowSpec<TTokens> {
  providerLabel: string;
  callbackPath: string;
  portStart: number;
  portEnd: number;
  ports?: number[];
  redirectUriHost: "localhost" | "127.0.0.1";
  verifierBytes?: number;
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
  buildAuthorizeUrl(args: AuthorizeUrlArgs): string;
  exchange(args: ExchangeArgs): Promise<TTokens>;
}

export interface PkceFlowHandle<TTokens> {
  url: string;
  result: Promise<TTokens>;
  submitCode(pasted: string): void;
  cancel(): void;
}

export function generateState(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

export async function runPkceFlow<TTokens>(
  spec: PkceFlowSpec<TTokens>,
): Promise<PkceFlowHandle<TTokens>> {
  const controller = new AbortController();
  const abort = (): void => controller.abort(spec.signal?.reason);
  spec.signal?.throwIfAborted();
  spec.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new DOMException("Sign-in expired.", "TimeoutError")),
    spec.timeoutMs ?? LOGIN_TIMEOUT_MS,
  );
  const dispose = (): void => {
    clearTimeout(timer);
    spec.signal?.removeEventListener("abort", abort);
  };
  let abandonCallback = (): void => {};
  try {
    const pkce = await generatePkce(spec.verifierBytes);
    const state = generateState();
    const callback = listenForOAuthCallback({
      providerLabel: spec.providerLabel,
      callbackPath: spec.callbackPath,
      ports:
        spec.ports ??
        Array.from({ length: spec.portEnd - spec.portStart }, (_, index) => spec.portStart + index),
      state,
      signal: controller.signal,
    });
    abandonCallback = () => {
      void callback.result.catch(() => {});
      controller.abort();
      callback.close();
    };
    const redirectUri = `http://${spec.redirectUriHost}:${callback.port}${spec.callbackPath}`;
    const url = spec.buildAuthorizeUrl({
      challenge: pkce.challenge,
      state,
      redirectUri,
      port: callback.port,
    });
    const result = callback.result
      .then((response) =>
        spec.exchange({
          ...response,
          verifier: pkce.verifier,
          redirectUri,
          port: callback.port,
          signal: controller.signal,
        }),
      )
      .finally(() => {
        callback.close();
        dispose();
      });
    return { url, result, submitCode: callback.submitCode, cancel: () => controller.abort() };
  } catch (error) {
    abandonCallback();
    dispose();
    throw error;
  }
}

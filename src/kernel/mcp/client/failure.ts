import { describeMcpError } from "@/kernel/mcp/oauth/errors.ts";
import {
  McpConnectionClosedError,
  McpHttpError,
  type McpServerConfig,
} from "@/kernel/mcp/protocol/types.ts";
import { errnoCode } from "@/kernel/std/errno.ts";
import { clipWellFormed } from "@/kernel/std/text/text.ts";

/** What a server's failed connection reported, fit to quote to the model. */
export interface McpConnectionFailure {
  readonly code?: string;
  readonly message?: string;
}

/** Longest error text quoted to the model. */
const MESSAGE_LIMIT = 500;

/**
 * Characters that would let quoted text escape the quotes around it: ASCII
 * quotes, angle brackets and semicolons, and the Unicode marks drawn like them.
 */
const QUOTE_LOOKALIKES =
  /[<>";\u2018\u2019\u201A\u201C\u201D\u201E\u00AB\u00BB\u2039\u203A\u2329\u232A\u27E8\u27E9\u27EA\u27EB\u3008\u3009\u300A\u300B]/g;

const INVISIBLE_CHARACTERS = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/**
 * The code and text a connection error carries, cleaned for quoting: secrets
 * the server holds are masked, control and quote-like characters blanked, runs
 * of whitespace folded, and the text cut short.
 */
export function describeConnectionFailure(
  serverName: string,
  error: unknown,
  config?: McpServerConfig,
): McpConnectionFailure {
  if (error instanceof McpConnectionClosedError) {
    return { code: CONNECTION_CLOSED, message: CONNECTION_CLOSED_TEXT };
  }
  const code = failureCode(error);
  const text = quotable(describeMcpError(serverName, error, config));
  const needsPrefix = code !== null && RUNTIME_PREFIXED_CODES.has(code) && !text.startsWith(code);
  const message = needsPrefix ? `${code}: ${text}` : text;
  return {
    ...(code !== null ? { code: quotable(code) } : {}),
    ...(text.length > 0 ? { message: clipWellFormed(message, MESSAGE_LIMIT) } : {}),
  };
}

/** A connection that ended before it could be used, in the protocol's own words. */
const CONNECTION_CLOSED = "CONNECTION_CLOSED";
const CONNECTION_CLOSED_TEXT = "Connection closed";

/**
 * Socket failure names some runtimes use in place of the system's: each is
 * reported under the system name, so the same failure reads the same on every
 * runtime.
 */
const SYSTEM_CODE_FOR: ReadonlyMap<string, string> = new Map([
  ["ConnectionRefused", "ECONNREFUSED"],
  ["ConnectionReset", "ECONNRESET"],
]);

/** System socket codes whose text is reported with the code in front of it. */
const RUNTIME_PREFIXED_CODES: ReadonlySet<string> = new Set(["ECONNREFUSED", "ECONNRESET"]);

function failureCode(error: unknown): string | null {
  if (error instanceof McpHttpError) return String(error.status);
  const code = errnoCode(error);
  return code === null ? null : (SYSTEM_CODE_FOR.get(code) ?? code);
}

function quotable(text: string): string {
  const folded = clipWellFormed(text, text.length)
    .normalize("NFKC")
    .replace(INVISIBLE_CHARACTERS, " ")
    .replace(QUOTE_LOOKALIKES, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clipWellFormed(folded, MESSAGE_LIMIT);
}

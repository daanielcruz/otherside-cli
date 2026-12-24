import { parseWwwAuthenticate } from "@/kernel/mcp/oauth/discovery.ts";
import { UnauthorizedError } from "@/kernel/mcp/protocol/types.ts";

/**
 * A 401 as the transports report it: where it happened, the status and the challenge's
 * error code. The challenge text itself is the server's and is never repeated.
 */
export function unauthorizedError(where: string, header: string | null): UnauthorizedError {
  const challenge = parseWwwAuthenticate(header);
  const code = challenge?.error ? ` (${challenge.error})` : "";
  return new UnauthorizedError({
    message: `${where} → HTTP 401${code} — run \`/mcp\` to authorize`,
    challenge: {
      resourceMetadataUrl: challenge?.resourceMetadataUrl ?? null,
      scope: challenge?.scope ?? null,
    },
  });
}

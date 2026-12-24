import { isAnthropicWorkspaceId } from "@/kernel/storage/credentials.ts";

const CREDENTIAL_HEADERS = new Set(["authorization", "x-api-key"]);

/**
 * `ANTHROPIC_CUSTOM_HEADERS` carries curl-style `Name: Value` lines. Names and
 * values are trimmed; blank or colon-less lines are ignored. Credential
 * headers stay owned by the resolved auth so an environment override can never
 * silently replace the signed-in account.
 */
export function anthropicCustomHeaders(
  environment: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of (environment.ANTHROPIC_CUSTOM_HEADERS ?? "").split(/\n|\r\n/)) {
    if (!line.trim()) continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!name || CREDENTIAL_HEADERS.has(name.toLowerCase())) continue;
    if (name.toLowerCase() === "anthropic-workspace-id" && !isAnthropicWorkspaceId(value)) {
      continue;
    }
    headers[name] = value;
  }
  return headers;
}

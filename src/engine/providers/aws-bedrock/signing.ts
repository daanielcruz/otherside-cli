import { BEDROCK_SIGNING_SERVICE } from "@/engine/providers/anthropic/bedrock/models.ts";
import {
  type AwsSigningCredentials,
  payloadDigest,
  signRequest,
} from "@/engine/providers/anthropic/bedrock/sigv4.ts";
import { roleSigningCredentials } from "@/engine/providers/anthropic/bedrock/sso-session.ts";
import { type BedrockCredential, isBedrockSsoCredential } from "@/kernel/storage/credentials.ts";

export type RequestAuthority = { apiKey: string } | AwsSigningCredentials;

export async function authorityFor(
  credential: BedrockCredential,
  refetch: boolean,
): Promise<RequestAuthority> {
  if ("apiKey" in credential) return { apiKey: credential.apiKey };
  if (isBedrockSsoCredential(credential)) {
    return roleSigningCredentials(credential, { kind: "standard" }, { refetch });
  }
  return credential;
}

export function authorizationHeaders(input: {
  authority: RequestAuthority;
  method: "GET" | "POST";
  region: string;
  url: URL;
  headers: Record<string, string>;
  body: string;
}): Record<string, string> {
  if ("apiKey" in input.authority) return { Authorization: `Bearer ${input.authority.apiKey}` };
  const digest = { "x-amz-content-sha256": payloadDigest(input.body) };
  return {
    ...digest,
    ...signRequest(
      {
        method: input.method,
        url: input.url,
        headers: { ...input.headers, ...digest },
        body: input.body,
      },
      input.authority,
      {
        region: input.region,
        service: BEDROCK_SIGNING_SERVICE,
        now: new Date(),
      },
    ),
  };
}

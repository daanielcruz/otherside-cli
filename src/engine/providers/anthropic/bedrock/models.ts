import { parseModelId } from "@/engine/model/catalog.ts";

const PROFILE_NAME_OVERRIDES: Readonly<Record<string, string>> = {
  "claude-opus-4-6": "claude-opus-4-6-v1",
};

export function inferenceProfilePrefix(region: string): string {
  if (region.startsWith("us-gov-")) return "us-gov";
  if (region.startsWith("us-")) return "us";
  if (region.startsWith("eu-")) return "eu";
  if (region.startsWith("ap-")) return "apac";
  return "global";
}

export function anthropicProfileName(model: string): string {
  const { base } = parseModelId(model);
  return `anthropic.${PROFILE_NAME_OVERRIDES[base] ?? base}`;
}

/** The model id Bedrock routes on: a cross-region inference profile for the credential's region. */
export function inferenceProfileId(model: string, region: string): string {
  return `${inferenceProfilePrefix(region)}.${anthropicProfileName(model)}`;
}

/** The service name Bedrock requests are signed for. */
export const BEDROCK_SIGNING_SERVICE = "bedrock";

export function runtimeBaseUrl(region: string): string {
  return (
    process.env.ANTHROPIC_BEDROCK_BASE_URL?.trim().replace(/\/+$/, "") ||
    `https://bedrock-runtime.${region}.amazonaws.com`
  );
}

export function invokeStreamPath(profileId: string): string {
  return `/model/${encodeURIComponent(profileId)}/invoke-with-response-stream`;
}

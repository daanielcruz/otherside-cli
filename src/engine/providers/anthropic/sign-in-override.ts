import type { SignInOverride } from "@/engine/contract/login.ts";
import { anthropicApiKeyForm } from "@/engine/providers/anthropic/auth.ts";
import { BEDROCK_SIGN_IN_FORMS } from "@/engine/providers/anthropic/bedrock/sign-in.ts";
import { anthropicBedrockSelected, type CredentialsBundle } from "@/kernel/storage/credentials.ts";

const OVERRIDE_MESSAGE =
  "OTHERSIDE_USE_BEDROCK chooses the Anthropic sign-in for this session. Unset it to switch here.";

/** While `OTHERSIDE_USE_BEDROCK` is set, the lane it holds and the sign-ins that end in that lane. */
export function anthropicSignInOverride(): SignInOverride | null {
  if (process.env.OTHERSIDE_USE_BEDROCK === undefined) return null;
  return anthropicBedrockSelected(null)
    ? {
        lane: "bedrock",
        message: OVERRIDE_MESSAGE,
        methods: BEDROCK_SIGN_IN_FORMS.map((form) => form.method),
      }
    : { lane: "direct", message: OVERRIDE_MESSAGE, methods: ["oauth", anthropicApiKeyForm.method] };
}

/** Whether the process environment supplies or selects the credential the standard sign-in uses. */
export function anthropicHeldByEnvironment(bundle: CredentialsBundle | null): boolean {
  if (process.env.OTHERSIDE_USE_BEDROCK !== undefined) return true;
  if (anthropicBedrockSelected(bundle))
    return Boolean(process.env.AWS_BEARER_TOKEN_BEDROCK?.trim());
  return Boolean(
    process.env.OTHERSIDE_ANTHROPIC_API_KEY?.trim() || process.env.ANTHROPIC_API_KEY?.trim(),
  );
}

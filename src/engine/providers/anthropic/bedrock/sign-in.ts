import type { SessionSignIn } from "@/engine/accounts/session-sign-in.ts";
import { notSignedInMessage } from "@/engine/accounts/sign-in-guidance.ts";
import type { SignInField, SignInForm } from "@/engine/contract/login.ts";
import { API_KEY_FIELD } from "@/engine/providers/_shared/oauth/api-key.ts";
import {
  beginIdentityCenterSignIn,
  normalizeStartUrl,
} from "@/engine/providers/anthropic/bedrock/identity-center.ts";
import { forgetRoleCredentials } from "@/engine/providers/anthropic/bedrock/sso-session.ts";
import { anthropicCredentialOf } from "@/engine/providers/anthropic/request-sign-in.ts";
import { maskSecret } from "@/kernel/std/text/mask.ts";
import {
  BEDROCK_DEFAULT_REGION,
  type BedrockCredential,
  isBedrockSsoCredential,
  loadAll,
  resolveAnthropicSignIn,
  saveAnthropicSignIn,
} from "@/kernel/storage/credentials.ts";

export const BEDROCK_SIGN_IN_GROUP = "Amazon Bedrock";

const AWS_REGION_PATTERN = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;

export const REGION_FIELD: SignInField = {
  id: "region",
  label: "AWS region",
  secret: false,
  optional: false,
  default: BEDROCK_DEFAULT_REGION,
  validate: (value) =>
    AWS_REGION_PATTERN.test(value) ? null : "Enter an AWS region such as us-east-1.",
};

/** How a Bedrock sign-in is named on screen: its kind, a masked identity and its region. */
export function bedrockSignInSummary(credential: BedrockCredential): string {
  const identity =
    "apiKey" in credential
      ? `API key ${maskSecret(credential.apiKey)}`
      : isBedrockSsoCredential(credential)
        ? `IAM Identity Center ${credential.roleName} · ${maskSecret(credential.accountId)}`
        : `access key ${maskSecret(credential.accessKeyId)}`;
  return `${identity} · ${credential.region}`;
}

/** The stored Bedrock sign-in's values a form may start from again: never a secret or a key id. */
async function storedBedrockValues(): Promise<Record<string, string>> {
  return bedrockFormValues((await loadAll()).anthropicBedrock);
}

/** Where a completed Bedrock sign-in stores its credential. */
export type BedrockCredentialStore = (
  credential: BedrockCredential,
  signal?: AbortSignal,
) => Promise<void>;

async function saveBedrockSignIn(credential: BedrockCredential, signal?: AbortSignal) {
  await saveAnthropicSignIn({ lane: "bedrock", credential }, signal);
  if (isBedrockSsoCredential(credential)) forgetRoleCredentials();
}

/** The Bedrock forms, in the order the Anthropic sign-in lists them, storing through `store`. */
export function bedrockSignInForms(
  store: BedrockCredentialStore,
  defaults: () => Promise<Record<string, string>>,
): readonly SignInForm[] {
  const apiKeyForm: SignInForm = {
    method: "bedrock_api_key",
    label: "Use a Bedrock API key",
    group: BEDROCK_SIGN_IN_GROUP,
    fields: [API_KEY_FIELD, REGION_FIELD],
    defaults,
    save: ({ apiKey = "", region = BEDROCK_DEFAULT_REGION }, signal) =>
      store({ apiKey, region }, signal),
  };
  const accessKeyForm: SignInForm = {
    method: "bedrock_access_key",
    label: "Use an AWS access key",
    group: BEDROCK_SIGN_IN_GROUP,
    defaults,
    fields: [
      { id: "accessKeyId", label: "Access key ID", secret: false, optional: false },
      { id: "secretAccessKey", label: "Secret access key", secret: true, optional: false },
      {
        id: "sessionToken",
        label: "Session token",
        secret: true,
        optional: true,
        description: "Only for temporary credentials, which expire.",
      },
      REGION_FIELD,
    ],
    save: ({ accessKeyId = "", secretAccessKey = "", sessionToken, region }, signal) =>
      store(
        {
          accessKeyId,
          secretAccessKey,
          ...(sessionToken ? { sessionToken } : {}),
          region: region ?? BEDROCK_DEFAULT_REGION,
        },
        signal,
      ),
  };
  const identityCenterForm: SignInForm = {
    method: "bedrock_sso",
    label: "AWS IAM Identity Center",
    group: BEDROCK_SIGN_IN_GROUP,
    defaults,
    fields: [
      {
        id: "startUrl",
        label: "Start URL",
        secret: false,
        optional: false,
        description:
          "Your AWS access portal address, such as https://d-0000000000.awsapps.com/start.",
        validate: (value) =>
          /^https:\/\/[^\s/]+\/\S*$/.test(normalizeStartUrl(value))
            ? null
            : "Enter the AWS access portal address (https://…/start).",
      },
      { ...REGION_FIELD, id: "ssoRegion", label: "Identity Center region" },
      { ...REGION_FIELD, label: "Bedrock region" },
    ],
    begin: async (values, { signal, onSelection }) => {
      const flow = await beginIdentityCenterSignIn(
        {
          startUrl: values.startUrl ?? "",
          ssoRegion: values.ssoRegion ?? BEDROCK_DEFAULT_REGION,
          region: values.region ?? BEDROCK_DEFAULT_REGION,
        },
        { signal, onSelection },
      );
      return { ...flow, result: flow.result.then((credential) => store(credential, signal)) };
    },
  };
  return [identityCenterForm, apiKeyForm, accessKeyForm];
}

/** The Bedrock values a form may start from again: never a secret or a key id. */
export function bedrockFormValues(stored: BedrockCredential | undefined): Record<string, string> {
  if (!stored) return {};
  if (!isBedrockSsoCredential(stored)) return { region: stored.region };
  return { startUrl: stored.startUrl, ssoRegion: stored.ssoRegion, region: stored.region };
}

/** The Bedrock forms, in the order the Anthropic sign-in lists them. */
export const BEDROCK_SIGN_IN_FORMS: readonly SignInForm[] = bedrockSignInForms(
  saveBedrockSignIn,
  storedBedrockValues,
);

/** The credential a Bedrock request signs with: the sign-in's, while it is a Bedrock one. */
export async function currentBedrockCredential(signIn: SessionSignIn): Promise<BedrockCredential> {
  const resolved =
    signIn.kind === "standard"
      ? resolveAnthropicSignIn(await loadAll())
      : anthropicCredentialOf(signIn);
  if (resolved?.lane !== "bedrock") throw new Error(notSignedInMessage("anthropic"));
  return resolved.credential;
}

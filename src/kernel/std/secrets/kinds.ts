export const SECRET_KINDS = [
  "anthropic-key",
  "openai-key",
  "nvidia-key",
  "xai-key",
  "google-api-key",
  "google-oauth-token",
  "groq-key",
  "github-token",
  "gitlab-token",
  "slack-token",
  "aws-access-key-id",
  "aws-secret-key",
  "jwt",
  "private-key",
  "url-password",
  "bearer-token",
  "basic-credentials",
  "named-secret",
  "flag-secret",
  "command-password",
] as const;

export type SecretKind = (typeof SECRET_KINDS)[number];

const SECRET_LABELS: Readonly<Record<SecretKind, string>> = {
  "anthropic-key": "Anthropic API key",
  "openai-key": "OpenAI-style API key",
  "nvidia-key": "NVIDIA API key",
  "xai-key": "xAI API key",
  "google-api-key": "Google API key",
  "google-oauth-token": "Google OAuth token",
  "groq-key": "Groq API key",
  "github-token": "GitHub token",
  "gitlab-token": "GitLab token",
  "slack-token": "Slack token",
  "aws-access-key-id": "AWS access key id",
  "aws-secret-key": "AWS secret access key",
  jwt: "JSON web token",
  "private-key": "private key",
  "url-password": "password in a URL",
  "bearer-token": "bearer token",
  "basic-credentials": "basic auth credentials",
  "named-secret": "named secret",
  "flag-secret": "secret given as a command option",
  "command-password": "password on a command line",
};

/** How a kind reads to a person. */
export function secretLabel(kind: SecretKind): string {
  return SECRET_LABELS[kind];
}

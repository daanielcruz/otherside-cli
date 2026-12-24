import {
  credentialsSnapshot,
  isGoogleCloudApiKeyCredential,
} from "@/kernel/storage/credentials.ts";

/**
 * The two ways a Google Cloud sign-in signs requests: the gcloud account
 * through a project's Vertex endpoint, or a Gemini API key through the AI
 * Studio API.
 */
type GoogleCloudLane = "gcloud" | "api_key";

const SOURCE_LABELS: Record<GoogleCloudLane, string> = {
  gcloud: "Google Cloud CLI",
  api_key: "Gemini API key",
};

/** The lane of the stored sign-in; a signed-out store reads as `gcloud`. */
function googleCloudLane(): GoogleCloudLane {
  return isGoogleCloudApiKeyCredential(credentialsSnapshot()["google-cloud"])
    ? "api_key"
    : "gcloud";
}

/** Whether requests go through a Gemini API key rather than a gcloud project. */
export function usesGeminiApiKey(): boolean {
  return googleCloudLane() === "api_key";
}

/** How the usage panel and footer name where the sign-in in use comes from. */
export function googleCloudSourceLabel(): string {
  return SOURCE_LABELS[googleCloudLane()];
}

import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { SavedSignInForm } from "@/engine/contract/login.ts";
import type { AuthStrategy } from "@/engine/contract/types.ts";
import { API_KEY_FIELD } from "@/engine/providers/_shared/oauth/api-key.ts";
import {
  type GoogleCloudCredential,
  isGoogleCloudApiKeyCredential,
  isUsableGoogleCloudCredential,
  loadFor,
  saveFor,
} from "@/kernel/storage/credentials.ts";
import { checkStudioKey } from "./ai-studio.ts";
import { clearGoogleCloudCatalogCache, refreshGoogleCloudCatalog } from "./catalog.ts";
import { CLOUD_PROVIDER } from "./routes.ts";

const execute = promisify(execFile);
const GCLOUD_TIMEOUT_MS = 30_000;
const GCLOUD_MAX_BUFFER_BYTES = 64 * 1024;
const PROJECT_ID_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const GCLOUD_UNSET = "(unset)";

function validateProjectId(value: string): string | null {
  return PROJECT_ID_PATTERN.test(value) ? null : "Enter a valid Google Cloud project ID.";
}

async function runGcloud(args: string[], signal?: AbortSignal): Promise<string> {
  try {
    const { stdout } = await execute("gcloud", [...args, "--quiet"], {
      cwd: homedir(),
      signal,
      timeout: GCLOUD_TIMEOUT_MS,
      maxBuffer: GCLOUD_MAX_BUFFER_BYTES,
    });
    const trimmed = stdout.trim();
    if (trimmed && trimmed !== GCLOUD_UNSET) return trimmed;
  } catch {
    signal?.throwIfAborted();
  }
  throw new Error(
    "Google Cloud sign-in unavailable. Install the Google Cloud CLI and run gcloud auth login.",
  );
}

export function cloudAccessToken(account: string, signal?: AbortSignal): Promise<string> {
  return runGcloud(["auth", "print-access-token", `--account=${account}`], signal);
}

async function storeCredential(
  credential: GoogleCloudCredential,
  signal?: AbortSignal,
): Promise<void> {
  await saveFor(CLOUD_PROVIDER, credential, signal);
  clearGoogleCloudCatalogCache();
  await refreshGoogleCloudCatalog({ force: true, ...(signal ? { signal } : {}) }).catch(
    () => false,
  );
}

export const projectForm: SavedSignInForm = {
  method: "gcloud",
  label: "Use a Google Cloud project",
  fields: [
    {
      id: "project",
      label: "Project ID",
      secret: false,
      optional: false,
      description: "Requests use the active gcloud account and are billed to this project.",
      validate: validateProjectId,
    },
  ],
  async defaults(source) {
    const stored = await loadFor(CLOUD_PROVIDER);
    if (isUsableGoogleCloudCredential(stored) && !isGoogleCloudApiKeyCredential(stored)) {
      return { project: stored.project };
    }
    if (source === "catalog") return {};
    const project = await runGcloud(["config", "get-value", "project"]).catch(() => "");
    return project ? { project } : {};
  },
  async save({ project = "" }, signal) {
    const id = project.trim();
    const problem = validateProjectId(id);
    if (problem) throw new Error(problem);
    const account = await runGcloud(["config", "get-value", "account"], signal);
    await cloudAccessToken(account, signal);
    await storeCredential({ project: id, account }, signal);
  },
};

export const geminiApiKeyForm: SavedSignInForm = {
  method: "gemini_api_key",
  label: "Use a Gemini API key (AI Studio)",
  fields: [
    {
      ...API_KEY_FIELD,
      description: "A key from Google AI Studio. Requests are billed to its project there.",
    },
  ],
  async save({ apiKey = "" }, signal) {
    const key = apiKey.trim();
    if (!key) throw new Error("Enter a Gemini API key.");
    await checkStudioKey(key, signal);
    await storeCredential({ apiKey: key }, signal);
  },
};

export const auth: AuthStrategy = {
  async load() {
    const stored = await loadFor(CLOUD_PROVIDER);
    if (!isUsableGoogleCloudCredential(stored)) return null;
    return { kind: isGoogleCloudApiKeyCredential(stored) ? "api_key" : "oauth", raw: stored };
  },
  async refresh(credential) {
    return credential;
  },
  isExpired() {
    return false;
  },
};

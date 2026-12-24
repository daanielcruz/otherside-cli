import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signInFormDefaults, submitSignInForm } from "@/engine/accounts/login.ts";
import { providerUsageDetails } from "@/engine/contract/provider-fields.ts";
import { accountFingerprint } from "@/engine/providers/_shared/account-identity.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import {
  hasConfiguredProviderCredential,
  isUsableGoogleCloudCredential,
  loadAll,
  loadFor,
  saveFor,
} from "@/kernel/storage/credentials.ts";
import type { StudioModelEntry } from "../ai-studio.ts";
import { geminiApiKeyForm, projectForm } from "../auth.ts";
import { googleCloudCatalog, routesFromStudioModels } from "../catalog.ts";
import { config } from "../config.ts";
import { googleCloudSourceLabel } from "../lane.ts";
import { CLOUD_PROVIDER, setVerifiedGoogleCloudRoutes } from "../routes.ts";

const KEY = "test-gemini-key";
const PROJECT_CREDENTIAL = { project: "sample-project", account: "fixture@example.org" };
const CHAT = ["generateContent", "countTokens"];

function listing(id: string, methods: readonly string[], inputTokenLimit = 1_048_576) {
  return {
    name: `models/${id}`,
    inputTokenLimit,
    outputTokenLimit: 65_536,
    supportedGenerationMethods: methods,
  };
}

const FIXTURE_LISTING = [
  listing("gemini-4-neon", CHAT),
  listing("gemini-4-hydrogen", CHAT),
  listing("gemini-4-carbon", CHAT, 524_288),
  listing("gemini-3.5-flash", CHAT),
  listing("gemini-2.5-flash-preview-tts", ["generateContent"]),
  listing("gemini-embedding-001", ["embedContent"], 2048),
  listing("gemini-3-pro-image-preview", CHAT),
  listing("gemini-live-2.5-flash-preview", ["bidiGenerateContent"]),
  listing("gemini-2.5-flash-native-audio-preview", ["bidiGenerateContent", "generateContent"]),
  listing("gemini-3.5-flash-transcribe", CHAT),
  listing("gemini-robotics-er-1.5-preview", CHAT),
  listing("gemini-2.5-computer-use-preview", CHAT),
  listing("gemma-3-27b-it", CHAT, 131_072),
  listing("imagen-4.0-generate", ["predict"], 480),
  listing("veo-3.0-generate", ["predictLongRunning"], 480),
  listing("gemini-no-limit", CHAT, 0),
  listing("gemini-no-methods", []),
];

const originalFetch = globalThis.fetch;
const originalConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
let root: string;
let sent: { url: string; headers: Headers }[];

function fakeStudio(reply: () => Response | Promise<Response>): void {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    sent.push({ url: String(input), headers: new Headers(init?.headers) });
    return reply();
  }) as typeof fetch;
}

function studioListing(): Response {
  return Response.json({ models: FIXTURE_LISTING });
}

function writeStoredCredentials(value: unknown): void {
  writeFileSync(join(root, "credentials.json"), JSON.stringify({ [CLOUD_PROVIDER]: value }));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "google-cloud-api-key-"));
  mkdirSync(join(root, "config"));
  process.env.OTHERSIDE_CONFIG_DIR = root;
  sent = [];
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  googleCloudCatalog.clear();
  setVerifiedGoogleCloudRoutes(null);
  if (originalConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = originalConfigDir;
  removeScratch(root);
});

describe("Gemini API key sign-in form", () => {
  test("is offered next to the gcloud project form with one masked field", () => {
    const forms = config.beginLogin?.kind === "form" ? config.beginLogin.forms : [];
    expect(forms.map((form) => form.method)).toEqual(["gcloud", "gemini_api_key"]);
    expect(forms[1]?.label).toBe("Use a Gemini API key (AI Studio)");
    expect(forms[1]?.fields.map((field) => [field.id, field.secret])).toEqual([["apiKey", true]]);
  });

  test("stores a key that lists models, trimmed, and publishes the models it can call", async () => {
    fakeStudio(studioListing);
    await submitSignInForm(geminiApiKeyForm, { apiKey: `  ${KEY}  ` });
    expect(await loadFor(CLOUD_PROVIDER)).toEqual({ apiKey: KEY });
    const check = sent[0];
    expect(check?.url).toBe("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1");
    expect(check?.headers.get("x-goog-api-key")).toBe(KEY);
    expect(check?.headers.has("authorization")).toBe(false);
    for (const request of sent) expect(request.url).not.toContain(KEY);
    const cache = JSON.parse(readFileSync(join(root, "google-cloud-models.json"), "utf8"));
    expect(cache.routes.map((route: { id: string }) => route.id)).toEqual([
      "gemini-3.5-flash",
      "gemini-4-carbon",
      "gemini-4-hydrogen",
      "gemini-4-neon",
    ]);
    expect(JSON.stringify(cache)).not.toContain(KEY);
  });

  test("refuses a key Google rejects and stores nothing", async () => {
    fakeStudio(() =>
      Response.json(
        {
          error: {
            code: 400,
            message: "API key not valid. Please pass a valid API key.",
            status: "INVALID_ARGUMENT",
          },
        },
        { status: 400 },
      ),
    );
    const refusal = await submitSignInForm(geminiApiKeyForm, { apiKey: KEY }).catch(
      (error: Error) => error,
    );
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toContain("Google AI Studio did not accept this API key");
    expect((refusal as Error).message).not.toContain(KEY);
    expect(await loadFor(CLOUD_PROVIDER)).toBeNull();
    expect(existsSync(join(root, "google-cloud-models.json"))).toBe(false);
  });

  test("refuses a key without permission to list models", async () => {
    fakeStudio(() =>
      Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } }, { status: 403 }),
    );
    await expect(submitSignInForm(geminiApiKeyForm, { apiKey: KEY })).rejects.toThrow(
      "did not accept this API key",
    );
  });

  test("names an unreachable API without storing the key", async () => {
    fakeStudio(() => {
      throw new TypeError(`fetch failed for ${KEY}`);
    });
    const failure = await submitSignInForm(geminiApiKeyForm, { apiKey: KEY }).catch(
      (error: Error) => error,
    );
    expect((failure as Error).message).toBe(
      "Could not reach Google AI Studio to check the API key. Check your connection and try again.",
    );
    expect(await loadFor(CLOUD_PROVIDER)).toBeNull();
  });

  test("asks for the key when the field is empty", async () => {
    await expect(submitSignInForm(geminiApiKeyForm, { apiKey: "   " })).rejects.toThrow(
      "Enter the API key.",
    );
  });

  test("never pre-fills the stored key", async () => {
    await saveFor(CLOUD_PROVIDER, { apiKey: KEY });
    expect(await signInFormDefaults(geminiApiKeyForm)).toEqual({});
    expect(await signInFormDefaults(projectForm, "catalog")).toEqual({});
  });
});

describe("Google Cloud credential kinds", () => {
  test("a credential stored before the key sign-in existed still loads as the gcloud sign-in", async () => {
    writeStoredCredentials(PROJECT_CREDENTIAL);
    const stored = await loadFor(CLOUD_PROVIDER);
    expect(isUsableGoogleCloudCredential(stored)).toBe(true);
    expect(googleCloudSourceLabel()).toBe("Google Cloud CLI");
    expect(hasConfiguredProviderCredential(await loadAll(), CLOUD_PROVIDER)).toBe(true);
    expect(await signInFormDefaults(projectForm, "catalog")).toEqual({ project: "sample-project" });
  });

  test("a stored key is a usable sign-in that names its own source", async () => {
    writeStoredCredentials({ apiKey: KEY });
    expect(isUsableGoogleCloudCredential(await loadFor(CLOUD_PROVIDER))).toBe(true);
    expect(googleCloudSourceLabel()).toBe("Gemini API key");
    expect(providerUsageDetails(config, null)?.sourceLabel).toBe("Gemini API key");
    expect(hasConfiguredProviderCredential(await loadAll(), CLOUD_PROVIDER)).toBe(true);
  });

  test("rejects a blank key and a project credential without an account", () => {
    expect(isUsableGoogleCloudCredential({ apiKey: "  " })).toBe(false);
    expect(isUsableGoogleCloudCredential({ project: "sample-project" })).toBe(false);
  });

  test("names the key's account by a digest, never by the key", () => {
    writeStoredCredentials({ apiKey: KEY });
    const account = accountFingerprint(CLOUD_PROVIDER);
    expect(account).toStartWith("api-key:");
    expect(account).not.toContain(KEY);
    writeStoredCredentials(PROJECT_CREDENTIAL);
    expect(accountFingerprint(CLOUD_PROVIDER)).not.toStartWith("api-key:");
  });
});

describe("AI Studio model catalog", () => {
  test("keeps the Gemini chat models the key can generate with", () => {
    const routes = routesFromStudioModels(
      FIXTURE_LISTING.map(
        (model): StudioModelEntry => ({
          id: model.name.replace("models/", ""),
          inputTokenLimit: model.inputTokenLimit,
          generationMethods: model.supportedGenerationMethods,
        }),
      ),
    );
    expect(routes.map((route) => route.id)).toEqual([
      "gemini-3.5-flash",
      "gemini-4-carbon",
      "gemini-4-hydrogen",
      "gemini-4-neon",
    ]);
  });

  test("takes the context from the listing and the efforts from the model", () => {
    const [carbon, neon] = routesFromStudioModels([
      { id: "gemini-4-carbon", inputTokenLimit: 524_288, generationMethods: CHAT },
      { id: "gemini-4-neon", inputTokenLimit: 1_048_576, generationMethods: CHAT },
    ]);
    expect(carbon).toMatchObject({
      contextWindow: 524_288,
      autoCompactTokenLimit: 504_288,
      efforts: ["low", "medium", "high"],
      defaultEffort: "medium",
      protocol: "google",
      publisher: "google",
    });
    expect(neon).toMatchObject({
      contextWindow: 1_048_576,
      autoCompactTokenLimit: 1_015_576,
      efforts: ["low", "medium", "high", "xhigh"],
      defaultEffort: "high",
    });
  });

  test("lists once with the key in a header and keeps the verified routes for the key", async () => {
    await saveFor(CLOUD_PROVIDER, { apiKey: KEY });
    fakeStudio(studioListing);
    expect(await googleCloudCatalog.refresh({ force: true })).toBe(true);
    expect(sent.map((request) => request.url)).toEqual([
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
    ]);
    expect(sent[0]?.headers.get("x-goog-api-key")).toBe(KEY);
    expect(googleCloudCatalog.read()?.map((route) => route.id)).toEqual([
      "gemini-3.5-flash",
      "gemini-4-carbon",
      "gemini-4-hydrogen",
      "gemini-4-neon",
    ]);
  });

  test("follows the listing's next page", async () => {
    await saveFor(CLOUD_PROVIDER, { apiKey: KEY });
    let page = 0;
    fakeStudio(() => {
      page += 1;
      return page === 1
        ? Response.json({ models: [FIXTURE_LISTING[0]], nextPageToken: "next-page" })
        : Response.json({ models: [FIXTURE_LISTING[1]] });
    });
    expect(await googleCloudCatalog.refresh({ force: true })).toBe(true);
    expect(sent[1]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=next-page",
    );
    expect(googleCloudCatalog.read()?.map((route) => route.id)).toEqual([
      "gemini-4-hydrogen",
      "gemini-4-neon",
    ]);
  });

  test("keeps the cached routes when the listing fails", async () => {
    await saveFor(CLOUD_PROVIDER, { apiKey: KEY });
    fakeStudio(studioListing);
    await googleCloudCatalog.refresh({ force: true });
    fakeStudio(() => new Response("{}", { status: 503 }));
    expect(await googleCloudCatalog.refresh({ force: true })).toBe(false);
    expect(googleCloudCatalog.read()).toHaveLength(4);
  });

  test("does not reuse the project's cached routes for a key", async () => {
    await saveFor(CLOUD_PROVIDER, PROJECT_CREDENTIAL);
    writeFileSync(
      join(root, "google-cloud-models.json"),
      JSON.stringify({
        version: 1,
        key: "sample-project:fixture@example.org",
        routes: [{ id: "claude-opus-5-5", displayName: "Claude", efforts: [] }],
      }),
    );
    expect(googleCloudCatalog.read()?.map((route) => route.id)).toEqual(["claude-opus-5-5"]);
    await saveFor(CLOUD_PROVIDER, { apiKey: KEY });
    expect(googleCloudCatalog.read()).toBeNull();
  });
});

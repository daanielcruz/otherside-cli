import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoginFlow, SignInForm } from "@/engine/contract/login.ts";
import { getProviderConfig, registerProviderConfig } from "@/engine/contract/registry.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import { PROVIDER_ID_VALUES, type ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { providerCatalog } from "@/modes/acp/catalog.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

const PROVIDER_KEYS = [
  "authStatus",
  "extraSignIns",
  "id",
  "name",
  "order",
  "signInForms",
  "signInMethods",
  "storedSignIns",
];
const FORM_KEYS = ["fields", "label", "method"];
const GROUPED_FORM_KEYS = ["fields", "group", "label", "labelInGroup", "method"];
const FIELD_KEYS = new Set(["default", "description", "id", "label", "optional", "secret"]);
const SIGN_IN_STATUSES = [
  "succeeded",
  "failed",
  "expired",
  "cancelled",
  "verification_required",
  "selection_required",
];
const SIGN_IN_CHANGED_KEYS = new Set(["flowId", "message", "options", "status", "url"]);

const SIGN_IN_METHODS: Record<ProviderId, string[]> = {
  anthropic: ["oauth", "api_key"],
  antigravity: ["oauth"],
  codex: ["oauth"],
  deepseek: ["api_key"],
  zai: ["oauth", "api_key"],
  xai: ["oauth"],
  kimi: ["api_key"],
  minimax: ["api_key"],
  openai: [],
  "opencode-go": ["oauth", "api_key"],
  "google-cloud": [],
  "aws-bedrock": [],
};

function providerMeta(group: unknown): Frame {
  const meta = isRecord(group) && isRecord(group._meta) ? group._meta["otherside/provider"] : null;
  if (!isRecord(meta)) throw new Error("Missing provider description");
  return meta;
}

function catalogGroups(catalog: Frame): unknown[] {
  if (!Array.isArray(catalog.models)) throw new Error("Missing provider groups");
  return catalog.models;
}

function describedForms(meta: Frame): Frame[] {
  const forms = meta.signInForms;
  if (!Array.isArray(forms) || !forms.every(isRecord)) throw new Error("Missing sign-in forms");
  return forms;
}

function expectKnownKeys(meta: Frame): void {
  expect(Object.keys(meta).sort()).toEqual(PROVIDER_KEYS);
  for (const form of describedForms(meta)) {
    expect(Object.keys(form).sort()).toEqual(
      form.group === undefined ? FORM_KEYS : GROUPED_FORM_KEYS,
    );
    if (!Array.isArray(form.fields) || !form.fields.every(isRecord))
      throw new Error("Missing form fields");
    for (const field of form.fields)
      for (const key of Object.keys(field)) expect(FIELD_KEYS.has(key)).toBe(true);
  }
}

describe("ACP catalog of grouped sign-in forms", () => {
  let root: string;
  let previousConfig: string | undefined;
  const provider = "deepseek";
  const original = getProviderConfig(provider);

  const fixtureForm = (method: string, label: string, group?: string): SignInForm => ({
    method,
    label,
    ...(group !== undefined ? { group } : {}),
    fields: [
      { id: "region", label: "Region", secret: false, optional: false },
      { id: "token", label: "Token", secret: true, optional: true },
    ],
    async defaults() {
      return { region: "fixture-region-2", token: "fixture-stored-token" };
    },
    async save() {},
  });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "acp-sign-in-catalog-"));
    previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = root;
    if (!original) throw new Error("Missing provider");
    const beginLogin: LoginFlow = {
      kind: "form",
      forms: [
        fixtureForm("fixture_plain", "Fixture plain"),
        fixtureForm("fixture_first", "Fixture first", "Fixture cloud"),
        fixtureForm("fixture_second", "Fixture second", "Fixture cloud"),
      ],
    };
    registerProviderConfig({ ...original, beginLogin });
  });

  afterEach(() => {
    if (original) registerProviderConfig(original);
    if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
    removeScratch(root);
  });

  test("names a grouped form's group and its label inside it, beside the composed label", async () => {
    const catalog = await providerCatalog(2);
    const group = catalogGroups(catalog).find(
      (candidate) => isRecord(candidate) && candidate.groupId === provider,
    );
    const meta = providerMeta(group);
    const fixtureGroup = { id: "fixture-cloud", label: "Fixture cloud" };
    expect(
      describedForms(meta).map(({ method, label, group, labelInGroup }) => ({
        method,
        label,
        group,
        labelInGroup,
      })),
    ).toEqual([
      {
        method: "fixture_plain",
        label: "Fixture plain",
        group: undefined,
        labelInGroup: undefined,
      },
      {
        method: "fixture_first",
        label: "Fixture cloud · Fixture first",
        group: fixtureGroup,
        labelInGroup: "Fixture first",
      },
      {
        method: "fixture_second",
        label: "Fixture cloud · Fixture second",
        group: fixtureGroup,
        labelInGroup: "Fixture second",
      },
    ]);
    expectKnownKeys(meta);
    expect(Object.keys(describedForms(meta)[0] ?? {}).sort()).toEqual(FORM_KEYS);
    expect(describedForms(meta)[1]?.fields).toEqual([
      {
        id: "region",
        label: "Region",
        secret: false,
        optional: false,
        default: "fixture-region-2",
      },
      { id: "token", label: "Token", secret: true, optional: true },
    ]);
  });
});

describe("ACP sign-in wire", () => {
  afterEach(closeProtocolPeers);

  test("keeps every real provider's catalog entry, sign-in methods and statuses", async () => {
    const peer = new ProtocolPeer({}, { OTHERSIDE_ACP_ACCOUNT_FIXTURE: "1" });
    await peer.initialize(2);
    const catalog = await peer.result("_otherside/catalog");
    const methods = Object.fromEntries(
      catalogGroups(catalog).map((group) => {
        const meta = providerMeta(group);
        expectKnownKeys(meta);
        if (meta.id === "google-cloud") {
          expect(describedForms(meta).map((form) => form.method)).toEqual([
            "gcloud",
            "gemini_api_key",
          ]);
        }
        if (meta.id === "aws-bedrock") {
          expect(describedForms(meta).map((form) => form.method)).toEqual([
            "bedrock_sso",
            "bedrock_api_key",
            "bedrock_access_key",
          ]);
        }
        return [meta.id, meta.signInMethods];
      }),
    );
    expect(methods).toEqual(SIGN_IN_METHODS);
    expect(Object.keys(methods).sort()).toEqual([...PROVIDER_ID_VALUES].sort());

    const saved = await peer.result("_otherside/sign_in", { provider: "kimi", method: "api_key" });
    await peer.result("_otherside/sign_in_submit", {
      flowId: saved.flowId,
      apiKey: "fixture-key-0000",
    });
    await peer.wait((frame) => isRecord(frame.params) && frame.params.status === "succeeded");
    const cancelled = await peer.result("_otherside/sign_in", {
      provider: "kimi",
      method: "api_key",
    });
    await peer.result("_otherside/sign_in_cancel", { flowId: cancelled.flowId });
    await peer.wait((frame) => isRecord(frame.params) && frame.params.status === "cancelled");
    const changes = peer.frames.filter((frame) => frame.method === "_otherside/sign_in_changed");
    expect(changes.length).toBeGreaterThan(0);
    for (const change of changes) {
      if (!isRecord(change.params)) throw new Error("Missing sign-in status");
      expect(SIGN_IN_STATUSES).toContain(String(change.params.status));
      for (const key of Object.keys(change.params))
        expect(SIGN_IN_CHANGED_KEYS.has(key)).toBe(true);
    }
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

// The account description as a client that predates groups, stored sign-ins and the override
// decodes it: typed strictly, keys it does not know ignored.
const label = z.string().trim().min(1);
const olderField = z.object({
  id: label,
  label,
  secret: z.boolean(),
  optional: z.boolean(),
  default: z.string().optional(),
  description: z.string().optional(),
});
const olderForm = z.object({ method: label, label, fields: z.array(olderField) });
const olderProvider = z.object({
  id: label,
  name: label,
  authStatus: z.enum(["authenticated", "unauthenticated", "unknown"]),
  order: z.number().optional(),
  signInMethods: z.array(z.enum(["oauth", "api_key"])).optional(),
  signInForms: z.array(olderForm).optional(),
});
const olderCapabilities = z.object({
  "otherside/signIn": z.boolean(),
  "otherside/signInSubmit": z.boolean(),
  "otherside/signInCancel": z.boolean(),
  "otherside/signOut": z.boolean(),
  "otherside/usage": z.boolean(),
  "otherside/signInForms": z.boolean().optional(),
});

function anthropicMeta(catalog: Frame): unknown {
  const groups = Array.isArray(catalog.models) ? catalog.models : [];
  const group = groups.find(
    (candidate) => isRecord(candidate) && candidate.groupId === "anthropic",
  );
  return isRecord(group) && isRecord(group._meta) ? group._meta["otherside/provider"] : undefined;
}

describe("ACP account description for a client that knows only the earlier fields", () => {
  afterEach(closeProtocolPeers);

  test("decodes to the flat form list with composed labels while the new fields are sent", async () => {
    const peer = new ProtocolPeer(
      {},
      { OTHERSIDE_ACP_ACCOUNT_FIXTURE: "1", OTHERSIDE_USE_BEDROCK: undefined },
    );
    const initialized = await peer.initialize(2);
    const capabilities = isRecord(initialized.capabilities) ? initialized.capabilities._meta : {};
    expect(olderCapabilities.parse(capabilities)).toMatchObject({ "otherside/signIn": true });
    expect(capabilities).toMatchObject({ "otherside/storedSignIns": true });

    const started = await peer.result("_otherside/sign_in", {
      provider: "anthropic",
      method: "bedrock_api_key",
    });
    await peer.result("_otherside/sign_in_submit", {
      flowId: started.flowId,
      fields: { apiKey: "fixture-bedrock-key-0000", region: "us-east-1" },
    });
    await peer.wait((frame) => isRecord(frame.params) && frame.params.status === "succeeded");

    const raw = anthropicMeta(await peer.result("_otherside/catalog"));
    const bedrock = { id: "amazon-bedrock", label: "Amazon Bedrock" };
    expect(raw).toMatchObject({
      signInForms: [
        { method: "api_key" },
        { method: "bedrock_sso", group: bedrock, labelInGroup: "AWS IAM Identity Center" },
        { method: "bedrock_api_key", group: bedrock, labelInGroup: "Use a Bedrock API key" },
        { method: "bedrock_access_key", group: bedrock, labelInGroup: "Use an AWS access key" },
      ],
      storedSignIns: [{ id: "api_key" }, { id: "bedrock" }],
    });
    expect(raw).not.toHaveProperty("signInForms.0.group");

    const decoded = olderProvider.parse(raw);
    expect(Object.keys(decoded).sort()).toEqual([
      "authStatus",
      "id",
      "name",
      "order",
      "signInForms",
      "signInMethods",
    ]);
    expect(decoded.signInMethods).toEqual(["oauth", "api_key"]);
    expect(decoded.signInForms?.map((form) => [form.method, form.label])).toEqual([
      ["api_key", "Use an API key"],
      ["bedrock_sso", "Amazon Bedrock · AWS IAM Identity Center"],
      ["bedrock_api_key", "Amazon Bedrock · Use a Bedrock API key"],
      ["bedrock_access_key", "Amazon Bedrock · Use an AWS access key"],
    ]);
    for (const form of decoded.signInForms ?? [])
      expect(Object.keys(form).sort()).toEqual(["fields", "label", "method"]);

    const direct = await peer.result("_otherside/sign_in", {
      provider: "anthropic",
      method: "api_key",
    });
    await peer.result("_otherside/sign_in_submit", {
      flowId: direct.flowId,
      apiKey: "fixture-direct-key-0000",
    });
    await peer.wait(
      (frame) =>
        isRecord(frame.params) &&
        frame.params.flowId === direct.flowId &&
        frame.params.status === "succeeded",
    );
    expect(
      olderProvider.parse(anthropicMeta(await peer.result("_otherside/catalog"))),
    ).toMatchObject({ authStatus: "authenticated" });
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import "@/engine/providers/bootstrap.ts";
import { z } from "zod";
import {
  defaultScript,
  startIdentityCenterFixture,
} from "@/engine/providers/anthropic/bedrock/__tests__/identity-center-fixture.ts";
import { startCustomEndpointFixture } from "@/engine/providers/openai/__tests__/endpoint-fixture.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  modelGroups,
  modelOption,
  providerGroup,
  providerStatus,
  signInMethodsOf,
} from "./protocol-fixtures.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

describe("ACP account extensions", () => {
  const secret = "fixture-private-material-48291";
  const accountEnvironment = { OTHERSIDE_ACP_ACCOUNT_FIXTURE: "1" };

  async function flow(peer: ProtocolPeer, method = "oauth", provider = "codex"): Promise<Frame> {
    return peer.result("_otherside/sign_in", { provider, method });
  }

  async function status(peer: ProtocolPeer, flowId: unknown, expected: string): Promise<Frame> {
    const frame = await peer.wait(
      (frame) =>
        frame.method === "_otherside/sign_in_changed" &&
        isRecord(frame.params) &&
        frame.params.flowId === flowId &&
        frame.params.status === expected,
    );
    if (!isRecord(frame.params)) throw new Error("Missing sign-in status");
    return frame.params;
  }

  function storedCredentials(peer: ProtocolPeer): Frame {
    const stored: unknown = JSON.parse(
      readFileSync(join(peer.root, "config/credentials.json"), "utf8"),
    );
    if (!isRecord(stored)) throw new Error("Invalid fixture credentials");
    return stored;
  }

  function redirect(started: Frame, state?: string): URL {
    const authorization = new URL(String(started.url));
    const callback = new URL(String(authorization.searchParams.get("redirect_uri")));
    callback.searchParams.set("code", secret);
    callback.searchParams.set("state", state ?? String(authorization.searchParams.get("state")));
    return callback;
  }

  async function assertPrivate(peer: ProtocolPeer): Promise<void> {
    await peer.close();
    const privateValues = [
      secret,
      ...peer.providerRequests.flatMap((request) =>
        typeof request.verifier === "string" ? [request.verifier] : [],
      ),
    ];
    for (const value of privateValues) {
      expect(JSON.stringify(peer.frames)).not.toContain(value);
      expect(peer.wireFrames.join("\n")).not.toContain(value);
      expect(peer.invalidLines.join("\n")).not.toContain(value);
      expect(await peer.stderr).not.toContain(value);
      expect(peer.logContents.join("\n")).not.toContain(value);
    }
    expect(
      peer.providerRequests.filter((request) => request.operation === "browser-open"),
    ).toHaveLength(0);
  }

  for (const version of [1, 2]) {
    test(`v${version} advertises account capabilities and configured sign-in methods`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      const initialized = await peer.initialize(version);
      const capabilities = version === 1 ? initialized.agentCapabilities : initialized.capabilities;
      expect(capabilities).toMatchObject({
        _meta: {
          "otherside/usage": true,
          "otherside/signIn": true,
          "otherside/signInSubmit": true,
          "otherside/signInCancel": true,
          "otherside/signOut": true,
        },
      });
      const catalog = await peer.result("_otherside/catalog");
      expect(providerGroup(catalog, "codex")._meta).toMatchObject({
        "otherside/provider": { signInMethods: ["oauth"] },
      });
      expect(providerGroup(catalog, "kimi")._meta).toMatchObject({
        "otherside/provider": { signInMethods: ["api_key"] },
      });
      expect(providerGroup(catalog, "openai")._meta).toMatchObject({
        "otherside/provider": { signInMethods: [] },
      });
    });

    test(`v${version} describes each form's fields and keeps the method list to the shared values`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      const initialized = await peer.initialize(version);
      const capabilities = version === 1 ? initialized.agentCapabilities : initialized.capabilities;
      expect(capabilities).toMatchObject({ _meta: { "otherside/signInForms": true } });
      const catalog = await peer.result("_otherside/catalog");
      const sharedMethods = z.array(z.enum(["oauth", "api_key"]));
      for (const group of modelGroups(catalog)) {
        const meta = isRecord(group._meta) ? group._meta["otherside/provider"] : undefined;
        expect(isRecord(meta) && sharedMethods.safeParse(meta.signInMethods).success).toBe(true);
      }
      expect(providerGroup(catalog, "anthropic")._meta).toMatchObject({
        "otherside/provider": {
          signInMethods: ["oauth", "api_key"],
          signInForms: [
            {
              method: "api_key",
              fields: [
                { id: "apiKey", secret: true, optional: false },
                { id: "workspaceId", label: "Workspace ID", secret: false, optional: true },
              ],
            },
            {
              method: "bedrock_sso",
              label: "Amazon Bedrock · AWS IAM Identity Center",
              fields: [
                { id: "startUrl", secret: false, optional: false },
                { id: "ssoRegion", default: "us-east-1" },
                { id: "region", default: "us-east-1" },
              ],
            },
            {
              method: "bedrock_api_key",
              label: "Amazon Bedrock · Use a Bedrock API key",
              fields: [
                { id: "apiKey", label: "API key", secret: true, optional: false },
                {
                  id: "region",
                  label: "AWS region",
                  secret: false,
                  optional: false,
                  default: "us-east-1",
                },
              ],
            },
            {
              method: "bedrock_access_key",
              label: "Amazon Bedrock · Use an AWS access key",
              fields: [
                { id: "accessKeyId", secret: false, optional: false },
                { id: "secretAccessKey", secret: true, optional: false },
                { id: "sessionToken", secret: true, optional: true },
                { id: "region", default: "us-east-1" },
              ],
            },
          ],
        },
      });
      expect(providerGroup(catalog, "codex")._meta).toMatchObject({
        "otherside/provider": { signInForms: [] },
      });
      expect(providerGroup(catalog, "openai")._meta).toMatchObject({
        "otherside/provider": {
          signInMethods: [],
          signInForms: [
            {
              method: "custom_endpoint",
              fields: [
                { id: "baseUrl", secret: false, optional: false },
                { id: "apiKey", secret: true, optional: true },
                { id: "model", secret: false, optional: true },
                { id: "contextWindow", secret: false, optional: true },
                { id: "outputTokenLimit", secret: false, optional: true },
              ],
            },
          ],
        },
      });
      await assertPrivate(peer);
    });

    test(`v${version} configures a custom endpoint by choosing a model and signs out`, async () => {
      const endpoint = startCustomEndpointFixture();
      try {
        const peer = new ProtocolPeer({}, accountEnvironment);
        await peer.initialize(version);
        const started = await flow(peer, "custom_endpoint", "openai");
        expect(started).toEqual({ flowId: expect.any(String), method: "custom_endpoint" });
        const submitted = await peer.request("_otherside/sign_in_submit", {
          flowId: started.flowId,
          fields: { baseUrl: endpoint.url, apiKey: secret },
        });
        expect(submitted.result).toEqual({});
        const asked = await status(peer, started.flowId, "selection_required");
        expect(asked.options).toEqual([
          {
            label: "fixture-model",
            description: "32K context",
            fields: { model: "fixture-model" },
          },
        ]);
        expect(peer.frames.indexOf(submitted)).toBeLessThan(
          peer.frames.findIndex((frame) => frame.method === "_otherside/sign_in_changed"),
        );
        expect(
          await peer.request("_otherside/sign_in_submit", {
            flowId: started.flowId,
            fields: { model: "fixture-model", extra: "invalid" },
          }),
        ).toMatchObject({ error: { code: -32602 } });
        await peer.result("_otherside/sign_in_submit", {
          flowId: started.flowId,
          fields: { model: "fixture-model" },
        });
        await status(peer, started.flowId, "succeeded");
        const catalog = await peer.result("_otherside/catalog");
        expect(providerStatus(catalog, "openai")).toBe("authenticated");
        expect(modelOption(catalog, "openai/fixture-model")).toMatchObject({
          name: "fixture-model",
        });
        expect(providerGroup(catalog, "openai")._meta).toMatchObject({
          "otherside/provider": {
            signInMethods: [],
            signInForms: [
              {
                fields: [
                  { id: "baseUrl", default: endpoint.url },
                  { id: "apiKey", secret: true },
                  { id: "model", default: "fixture-model" },
                  { id: "contextWindow", default: "32000" },
                  { id: "outputTokenLimit" },
                ],
              },
            ],
          },
        });
        const settings: unknown = JSON.parse(
          readFileSync(join(peer.root, "config/settings.json"), "utf8"),
        );
        expect(settings).toMatchObject({ defaultProvider: "xai", defaultModel: "acp-test-model" });
        expect(storedCredentials(peer).openai).toEqual({
          baseUrl: endpoint.url,
          apiKey: secret,
          model: "fixture-model",
          contextWindow: 32000,
        });
        expect(await peer.result("_otherside/sign_out", { provider: "openai" })).toEqual({});
        expect(providerStatus(await peer.result("_otherside/catalog"), "openai")).toBe(
          "unauthenticated",
        );
        expect(storedCredentials(peer).openai).toBeUndefined();
        await assertPrivate(peer);
      } finally {
        endpoint.stop();
      }
    });

    test(`v${version} configures a typed custom model with explicit limits and no API key`, async () => {
      const endpoint = startCustomEndpointFixture();
      try {
        const peer = new ProtocolPeer({}, accountEnvironment);
        await peer.initialize(version);
        const started = await flow(peer, "custom_endpoint", "openai");
        expect(
          await peer.result("_otherside/sign_in_submit", {
            flowId: started.flowId,
            fields: {
              baseUrl: endpoint.url,
              model: "fixture-typed",
              contextWindow: "48000",
              outputTokenLimit: "2000",
            },
          }),
        ).toEqual({});
        await status(peer, started.flowId, "succeeded");
        const catalog = await peer.result("_otherside/catalog");
        expect(providerStatus(catalog, "openai")).toBe("authenticated");
        expect(modelOption(catalog, "openai/fixture-typed")).toMatchObject({
          name: "fixture-typed",
        });
        expect(endpoint.requests.find((request) => request.method === "POST")).toMatchObject({
          authorization: null,
          body: { model: "fixture-typed", max_tokens: 2000 },
        });
        expect(storedCredentials(peer).openai).toEqual({
          baseUrl: endpoint.url,
          apiKey: "",
          model: "fixture-typed",
          contextWindow: 48000,
          outputTokenLimit: 2000,
        });
        await assertPrivate(peer);
      } finally {
        endpoint.stop();
      }
    });

    for (const discovery of ["failure", "empty"] as const) {
      test(`v${version} refuses a missing custom model after discovery ${discovery} and accepts a correction`, async () => {
        const endpoint = startCustomEndpointFixture(
          discovery === "failure"
            ? { discoveryStatus: 503, error: `Fixture refused ${secret}` }
            : { models: [] },
        );
        try {
          const peer = new ProtocolPeer({}, accountEnvironment);
          await peer.initialize(version);
          const started = await flow(peer, "custom_endpoint", "openai");
          const refused = await peer.request("_otherside/sign_in_submit", {
            flowId: started.flowId,
            fields: { baseUrl: endpoint.url, apiKey: secret },
          });
          expect(JSON.stringify(refused)).toContain(
            discovery === "failure" ? "HTTP 503" : "no models returned",
          );
          expect(refused).toMatchObject({
            error: {
              code: -32602,
              message: expect.stringMatching(/^Could not fetch models/),
              data: { field: "model" },
            },
          });

          expect(
            peer.frames.filter((frame) => frame.method === "_otherside/sign_in_changed"),
          ).toHaveLength(0);
          await peer.result("_otherside/sign_in_submit", {
            flowId: started.flowId,
            fields: { baseUrl: endpoint.url, model: "fixture-typed", contextWindow: "32000" },
          });
          await status(peer, started.flowId, "succeeded");
          expect(providerStatus(await peer.result("_otherside/catalog"), "openai")).toBe(
            "authenticated",
          );
          await assertPrivate(peer);
        } finally {
          endpoint.stop();
        }
      });
    }

    for (const choose of [false, true]) {
      test(`v${version} refuses the missing context window and keeps the custom form correctable after choice=${choose}`, async () => {
        const endpoint = startCustomEndpointFixture({ models: [{ id: "fixture-model" }] });
        try {
          const peer = new ProtocolPeer({}, accountEnvironment);
          await peer.initialize(version);
          const started = await flow(peer, "custom_endpoint", "openai");
          let refused: Frame;
          if (choose) {
            await peer.result("_otherside/sign_in_submit", {
              flowId: started.flowId,
              fields: { baseUrl: endpoint.url },
            });
            await status(peer, started.flowId, "selection_required");
            refused = await peer.request("_otherside/sign_in_submit", {
              flowId: started.flowId,
              fields: { model: "fixture-model" },
            });
          } else {
            refused = await peer.request("_otherside/sign_in_submit", {
              flowId: started.flowId,
              fields: { baseUrl: endpoint.url, model: "fixture-model" },
            });
          }
          expect(refused).toMatchObject({
            error: {
              code: -32602,
              message: "context window is required",
              data: { field: "contextWindow" },
            },
          });
          expect(endpoint.requests.every((request) => request.method === "GET")).toBe(true);
          await peer.result("_otherside/sign_in_submit", {
            flowId: started.flowId,
            fields: { baseUrl: endpoint.url, model: "fixture-model", contextWindow: "32000" },
          });
          await status(peer, started.flowId, "succeeded");
          expect(providerStatus(await peer.result("_otherside/catalog"), "openai")).toBe(
            "authenticated",
          );
          await assertPrivate(peer);
        } finally {
          endpoint.stop();
        }
      });
    }

    for (const action of ["save", "stop"]) {
      test(`v${version} answers a failed custom endpoint test with ${action}`, async () => {
        const endpoint = startCustomEndpointFixture({
          testStatus: 400,
          error: `Fixture rejected ${secret}`,
        });
        try {
          const peer = new ProtocolPeer({}, accountEnvironment);
          await peer.initialize(version);
          const started = await flow(peer, "custom_endpoint", "openai");
          await peer.result("_otherside/sign_in_submit", {
            flowId: started.flowId,
            fields: {
              baseUrl: endpoint.url,
              apiKey: secret,
              model: "fixture-model",
              contextWindow: "32000",
            },
          });
          const asked = await status(peer, started.flowId, "selection_required");
          expect(asked).toMatchObject({
            message: expect.stringContaining("Test request failed: HTTP 400"),
            options: [
              { label: "Save anyway", fields: { action: "save" } },
              { label: "Stop", fields: { action: "stop" } },
            ],
          });
          await peer.result("_otherside/sign_in_submit", {
            flowId: started.flowId,
            fields: { action },
          });
          await status(peer, started.flowId, action === "save" ? "succeeded" : "cancelled");
          expect(providerStatus(await peer.result("_otherside/catalog"), "openai")).toBe(
            action === "save" ? "authenticated" : "unauthenticated",
          );
          if (action === "stop") expect(storedCredentials(peer).openai).toBeUndefined();
          await assertPrivate(peer);
        } finally {
          endpoint.stop();
        }
      });
    }

    for (const phase of ["discovery", "choice", "test"]) {
      test(`v${version} cancels the custom endpoint flow during ${phase} without storing`, async () => {
        const endpoint = startCustomEndpointFixture({
          holdDiscovery: phase === "discovery",
          holdTest: phase === "test",
        });
        try {
          const peer = new ProtocolPeer({}, accountEnvironment);
          await peer.initialize(version);
          const started = await flow(peer, "custom_endpoint", "openai");
          const submission = peer.request("_otherside/sign_in_submit", {
            flowId: started.flowId,
            fields: {
              baseUrl: endpoint.url,
              ...(phase === "test" ? { model: "fixture-model", contextWindow: "32000" } : {}),
            },
          });
          if (phase === "discovery") await endpoint.discovery;
          else if (phase === "test") await endpoint.testing;
          else {
            await submission;
            await status(peer, started.flowId, "selection_required");
          }
          await peer.result("_otherside/sign_in_cancel", { flowId: started.flowId });
          await submission;
          await status(peer, started.flowId, "cancelled");
          expect(providerStatus(await peer.result("_otherside/catalog"), "openai")).toBe(
            "unauthenticated",
          );
          expect(storedCredentials(peer).openai).toBeUndefined();
          await assertPrivate(peer);
        } finally {
          endpoint.stop();
        }
      });
    }

    test(`v${version} signs in to Amazon Bedrock with form fields and signs out`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      await peer.initialize(version);
      const started = await flow(peer, "bedrock_api_key", "anthropic");
      await peer.result("_otherside/sign_in_submit", {
        flowId: started.flowId,
        fields: { apiKey: secret, region: "eu-west-1" },
      });
      await status(peer, started.flowId, "succeeded");
      expect(providerStatus(await peer.result("_otherside/catalog"), "anthropic")).toBe(
        "authenticated",
      );
      const stored = JSON.parse(readFileSync(join(peer.root, "config/credentials.json"), "utf8"));
      expect(stored.anthropicBedrock).toEqual({ apiKey: secret, region: "eu-west-1" });
      expect(stored.anthropicSignIn).toBe("bedrock");
      expect(await peer.result("_otherside/sign_out", { provider: "anthropic" })).toEqual({});
      expect(providerStatus(await peer.result("_otherside/catalog"), "anthropic")).toBe(
        "unauthenticated",
      );
      await assertPrivate(peer);
    });

    test(`v${version} signs in to Amazon Bedrock with an access key form`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      await peer.initialize(version);
      const started = await flow(peer, "bedrock_access_key", "anthropic");
      expect(started.method).toBe("bedrock_access_key");
      await peer.result("_otherside/sign_in_submit", {
        flowId: started.flowId,
        fields: { accessKeyId: "AKIAFIXTUREFIXTURE00", secretAccessKey: secret, sessionToken: "" },
      });
      await status(peer, started.flowId, "succeeded");
      const stored = JSON.parse(readFileSync(join(peer.root, "config/credentials.json"), "utf8"));
      expect(stored.anthropicBedrock).toEqual({
        accessKeyId: "AKIAFIXTUREFIXTURE00",
        secretAccessKey: secret,
        region: "us-east-1",
      });
      await assertPrivate(peer);
    });

    test(`v${version} refuses Identity Center regions with the form message and field data`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      await peer.initialize(version);
      const started = await flow(peer, "bedrock_sso", "anthropic");
      for (const field of ["ssoRegion", "region"]) {
        const refused = await peer.request("_otherside/sign_in_submit", {
          flowId: started.flowId,
          fields: { startUrl: "https://127.0.0.1:1/start", [field]: "not a region" },
        });
        expect(refused.error).toEqual({
          code: -32602,
          message: "Enter an AWS region such as us-east-1.",
          data: { field },
        });
      }
      expect(
        peer.frames.filter((frame) => frame.method === "_otherside/sign_in_changed"),
      ).toHaveLength(0);
      await peer.result("_otherside/sign_in_cancel", { flowId: started.flowId });
      await assertPrivate(peer);
    });

    test(`v${version} signs in with IAM Identity Center and asks for the account and role`, async () => {
      const identityCenter = startIdentityCenterFixture(
        defaultScript({
          pendingPolls: 0,
          accounts: [
            { accountId: "000000000001", accountName: "first", roles: ["ReadOnly"] },
            { accountId: "000000000002", accountName: "second", roles: ["Builder"] },
          ],
        }),
      );
      try {
        const peer = new ProtocolPeer(
          {},
          {
            ...accountEnvironment,
            AWS_ENDPOINT_URL_SSO_OIDC: identityCenter.url,
            AWS_ENDPOINT_URL_SSO: identityCenter.url,
          },
        );
        await peer.initialize(version);
        const started = await flow(peer, "bedrock_sso", "anthropic");
        const approval = await peer.result("_otherside/sign_in_submit", {
          flowId: started.flowId,
          fields: { startUrl: "https://d-0000000000.awsapps.com/start/#/" },
        });
        expect(approval).toMatchObject({
          userCode: "FIXT-CODE",
          url: expect.stringContaining("verify"),
        });
        const asked = await status(peer, started.flowId, "selection_required");
        expect(asked.options).toEqual([
          expect.objectContaining({ fields: { accountId: "000000000001", roleName: "ReadOnly" } }),
          expect.objectContaining({ fields: { accountId: "000000000002", roleName: "Builder" } }),
        ]);
        expect(
          await peer.request("_otherside/sign_in_submit", {
            flowId: started.flowId,
            fields: { accountId: "000000000009", roleName: "Builder" },
          }),
        ).toMatchObject({ error: { code: -32602 } });
        await peer.result("_otherside/sign_in_submit", {
          flowId: started.flowId,
          fields: { accountId: "000000000002", roleName: "Builder" },
        });
        await status(peer, started.flowId, "succeeded");
        const stored = JSON.parse(readFileSync(join(peer.root, "config/credentials.json"), "utf8"));
        expect(stored.anthropicBedrock).toMatchObject({
          startUrl: "https://d-0000000000.awsapps.com/start",
          accountId: "000000000002",
          roleName: "Builder",
        });
        expect(JSON.stringify(stored.anthropicBedrock)).not.toContain("roleCredentials");
        expect(providerStatus(await peer.result("_otherside/catalog"), "anthropic")).toBe(
          "authenticated",
        );
        await assertPrivate(peer);
      } finally {
        identityCenter.stop();
      }
    });

    test(`v${version} keeps flows started with a shared method to the shared statuses`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      await peer.initialize(version);
      const sharedStatuses = z.enum([
        "succeeded",
        "failed",
        "expired",
        "cancelled",
        "verification_required",
      ]);
      const started = await flow(peer, "bedrock_api_key", "anthropic");
      await peer.result("_otherside/sign_in_submit", { flowId: started.flowId, apiKey: secret });
      await status(peer, started.flowId, "succeeded");
      const oauth = await flow(peer);
      await peer.result("_otherside/sign_in_submit", {
        flowId: oauth.flowId,
        input: redirect(oauth).href,
      });
      await status(peer, oauth.flowId, "succeeded");
      const statuses = peer.frames
        .filter((frame) => frame.method === "_otherside/sign_in_changed")
        .map((frame) => (isRecord(frame.params) ? frame.params.status : undefined));
      expect(statuses).toEqual(["succeeded", "succeeded"]);
      expect(statuses.every((value) => sharedStatuses.safeParse(value).success)).toBe(true);
      expect(signInMethodsOf(await peer.result("_otherside/catalog"), "anthropic")).toEqual([
        "oauth",
        "api_key",
      ]);
      await assertPrivate(peer);
    });

    test(`v${version} fills a defaulted field and accepts the legacy key beside other fields`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      await peer.initialize(version);
      const started = await flow(peer, "bedrock_api_key", "anthropic");
      await peer.result("_otherside/sign_in_submit", { flowId: started.flowId, apiKey: secret });
      await status(peer, started.flowId, "succeeded");
      const stored = JSON.parse(readFileSync(join(peer.root, "config/credentials.json"), "utf8"));
      expect(stored.anthropicBedrock).toEqual({ apiKey: secret, region: "us-east-1" });
      await assertPrivate(peer);
    });

    test(`v${version} rejects a value named twice, a missing required field and an unknown method`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      await peer.initialize(version);
      expect(
        await peer.request("_otherside/sign_in", { provider: "anthropic", method: "sso" }),
      ).toMatchObject({ error: { code: -32602 } });
      const started = await flow(peer, "bedrock_api_key", "anthropic");
      expect(
        await peer.request("_otherside/sign_in_submit", {
          flowId: started.flowId,
          apiKey: secret,
          fields: { apiKey: secret },
        }),
      ).toMatchObject({ error: { code: -32602 } });
      expect(
        await peer.request("_otherside/sign_in_submit", {
          flowId: started.flowId,
          fields: { region: "eu-west-1" },
        }),
      ).toMatchObject({
        error: {
          code: -32602,
          message: "This sign-in requires API key.",
          data: { field: "apiKey" },
        },
      });
      expect(
        await peer.request("_otherside/sign_in_submit", {
          flowId: started.flowId,
          fields: { apiKey: secret, region: "not a region" },
        }),
      ).toMatchObject({
        error: {
          code: -32602,
          message: "Enter an AWS region such as us-east-1.",
          data: { field: "region" },
        },
      });
      const stored = JSON.parse(readFileSync(join(peer.root, "config/credentials.json"), "utf8"));
      expect(stored.anthropicBedrock).toBeUndefined();
      await peer.result("_otherside/sign_in_submit", {
        flowId: started.flowId,
        fields: { apiKey: secret, region: "eu-west-1" },
      });
      await status(peer, started.flowId, "succeeded");
      await assertPrivate(peer);
    });

    test(`v${version} ends a sign-in whose named workspace value is refused`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      await peer.initialize(version);
      const started = await flow(peer, "api_key", "anthropic");
      await peer.result("_otherside/sign_in_submit", {
        flowId: started.flowId,
        apiKey: secret,
        workspaceId: "two words",
      });
      await status(peer, started.flowId, "failed");
      await assertPrivate(peer);
    });

    test(`v${version} reads usage without fetch and refreshes with one coalesced update without a session`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      await peer.initialize(version);
      const cached = await peer.result("_otherside/usage");
      expect(cached.providers).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: "xai", scopes: [] })]),
      );
      expect(peer.providerRequests.filter((request) => request.operation === "usage")).toHaveLength(
        0,
      );
      const refreshed = await peer.result("_otherside/usage", { refresh: true });
      expect(refreshed.providers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "xai",
            scopes: expect.arrayContaining([
              expect.objectContaining({
                scopeKey: "five_hour",
                displayLabel: "Session",
                routing: expect.objectContaining({ utilizationPct: 86, trackingStatus: "tracked" }),
              }),
            ]),
            warning: expect.objectContaining({ severity: "warning" }),
          }),
        ]),
      );
      await peer.wait((frame) => frame.method === "_otherside/usage_changed");
      await peer.result("_otherside/usage");
      expect(
        peer.frames.filter((frame) => frame.method === "_otherside/usage_changed"),
      ).toHaveLength(1);
      expect(existsSync(join(peer.root, "sessions"))).toBe(false);
    });

    test(`v${version} coalesces usage updates until the active turn settles`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      await peer.initialize(version);
      const sessionId = await peer.session();
      const prompt = peer.prompt(sessionId, "hold");
      await peer.wait(
        (frame) => frame.method === "session/update" && JSON.stringify(frame).includes("Waiting"),
      );
      peer.child.send("account-usage-burst");
      await peer.wait(() =>
        peer.providerRequests.some((request) => request.operation === "usage-burst"),
      );
      const snapshot = await peer.result("_otherside/usage");
      expect(snapshot.providers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "xai",
            routing: expect.objectContaining({ utilizationPct: 72 }),
          }),
        ]),
      );
      expect(
        peer.frames.filter((frame) => frame.method === "_otherside/usage_changed"),
      ).toHaveLength(0);
      peer.notify("session/cancel", { sessionId });
      await prompt;
      await peer.wait((frame) => frame.method === "_otherside/usage_changed");
      await peer.result("_otherside/usage");
      expect(
        peer.frames.filter((frame) => frame.method === "_otherside/usage_changed"),
      ).toHaveLength(1);
    });

    test(`v${version} fails invalid API-key workspace input without replacing credentials`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      await peer.initialize(version);
      const started = await flow(peer, "api_key", "anthropic");
      await peer.result("_otherside/sign_in_submit", {
        flowId: started.flowId,
        apiKey: secret,
        workspaceId: "invalid\nworkspace",
      });
      await status(peer, started.flowId, "failed");
      expect(providerStatus(await peer.result("_otherside/catalog"), "anthropic")).toBe(
        "authenticated",
      );
      expect(
        peer.frames.filter((frame) => frame.method === "_otherside/catalog_changed"),
      ).toHaveLength(0);
      await assertPrivate(peer);
    });

    for (const submission of ["callback", "paste", "code"]) {
      test(`v${version} signs in using ${submission} and publishes one credential catalog change`, async () => {
        const peer = new ProtocolPeer({}, accountEnvironment);
        await peer.initialize(version);
        const started = await flow(peer);
        expect(typeof started.flowId).toBe("string");
        expect(started.supportsPaste).toBe(true);
        if (submission === "callback") expect((await fetch(redirect(started))).status).toBe(200);
        else
          await peer.result("_otherside/sign_in_submit", {
            flowId: started.flowId,
            input: submission === "paste" ? redirect(started).href : secret,
          });
        await status(peer, started.flowId, "succeeded");
        await peer.wait((frame) => frame.method === "_otherside/catalog_changed");
        expect(providerStatus(await peer.result("_otherside/catalog"), "codex")).toBe(
          "authenticated",
        );
        expect(providerStatus(await peer.result("_otherside/catalog"), "kimi")).toBe(
          "unauthenticated",
        );
        expect(
          peer.frames.filter((frame) => frame.method === "_otherside/catalog_changed"),
        ).toHaveLength(1);
        await assertPrivate(peer);
      });
    }

    test(`v${version} accepts an API key only in submit and signs out only that provider`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      await peer.initialize(version);
      const started = await flow(peer, "api_key", "kimi");
      await peer.result("_otherside/sign_in_submit", { flowId: started.flowId, apiKey: secret });
      await status(peer, started.flowId, "succeeded");
      expect(providerStatus(await peer.result("_otherside/catalog"), "kimi")).toBe("authenticated");
      expect(await peer.result("_otherside/sign_out", { provider: "kimi" })).toEqual({});
      const catalog = await peer.result("_otherside/catalog");
      expect(providerStatus(catalog, "kimi")).toBe("unauthenticated");
      expect(providerStatus(catalog, "xai")).toBe("authenticated");
      expect(providerStatus(catalog, "anthropic")).toBe("authenticated");
      await assertPrivate(peer);
    });

    test(`v${version} returns device instructions and finishes device sign-in`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      await peer.initialize(version);
      const started = await flow(peer, "oauth", "xai");
      expect(started).toMatchObject({
        userCode: "PUBLIC-CODE",
        verificationUrl: expect.stringContaining("127.0.0.1"),
      });
      await status(peer, started.flowId, "succeeded");
      await assertPrivate(peer);
    });

    for (const [scenario, expected] of [
      ["device-failure", "failed"],
      ["device-expiry", "expired"],
      ["device-pending", "cancelled"],
    ] as const) {
      test(`v${version} safely ends ${scenario} sign-in`, async () => {
        const peer = new ProtocolPeer(
          {},
          { ...accountEnvironment, OTHERSIDE_ACP_LOGIN_SCENARIO: scenario },
        );
        await peer.initialize(version);
        const started = await flow(peer, "oauth", "xai");
        if (scenario === "device-pending")
          await peer.result("_otherside/sign_in_cancel", { flowId: started.flowId });
        await status(peer, started.flowId, expected);
        expect(
          peer.frames.filter((frame) => frame.method === "_otherside/catalog_changed"),
        ).toHaveLength(0);
        await assertPrivate(peer);
      });
    }

    test(`v${version} rejects a second start, cancels and closes its callback port`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      await peer.initialize(version);
      const started = await flow(peer);
      expect(
        await peer.request("_otherside/sign_in", { provider: "kimi", method: "api_key" }),
      ).toMatchObject({ error: { code: -32600 } });
      await peer.result("_otherside/sign_in_cancel", { flowId: started.flowId });
      await status(peer, started.flowId, "cancelled");
      const port = Number(redirect(started).port);
      const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("free") });
      server.stop(true);
      expect(providerStatus(await peer.result("_otherside/catalog"), "codex")).toBe(
        "unauthenticated",
      );
      await flow(peer, "api_key", "kimi");
      await assertPrivate(peer);
    });

    for (const reason of ["state", "exchange", "expiry"]) {
      test(`v${version} reports safe ${reason} failure and releases its listener`, async () => {
        const peer = new ProtocolPeer(
          {},
          { ...accountEnvironment, OTHERSIDE_ACP_LOGIN_SCENARIO: reason },
        );
        await peer.initialize(version);
        const started = await flow(peer);
        if (reason !== "expiry")
          await peer.result("_otherside/sign_in_submit", {
            flowId: started.flowId,
            input: redirect(started, reason === "state" ? "foreign-state" : undefined).href,
          });
        await status(peer, started.flowId, reason === "expiry" ? "expired" : "failed");
        expect(providerStatus(await peer.result("_otherside/catalog"), "codex")).toBe(
          "unauthenticated",
        );
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: Number(redirect(started).port),
          fetch: () => new Response("free"),
        });
        server.stop(true);
        await assertPrivate(peer);
      });
    }

    for (const action of ["confirm", "cancel"]) {
      test(`v${version} handles account verification ${action} without opening a browser`, async () => {
        const peer = new ProtocolPeer(
          {},
          { ...accountEnvironment, OTHERSIDE_ACP_LOGIN_SCENARIO: "verification" },
        );
        await peer.initialize(version);
        const started = await flow(peer);
        await peer.result("_otherside/sign_in_submit", {
          flowId: started.flowId,
          input: redirect(started).href,
        });
        const verification = await status(peer, started.flowId, "verification_required");
        expect(typeof verification.url).toBe("string");
        if (action === "confirm")
          await peer.result("_otherside/sign_in_submit", {
            flowId: started.flowId,
            verified: true,
          });
        else await peer.result("_otherside/sign_in_cancel", { flowId: started.flowId });
        await status(peer, started.flowId, action === "confirm" ? "succeeded" : "cancelled");
        await assertPrivate(peer);
      });
    }

    test(`v${version} cancels an exchange without publishing late credentials`, async () => {
      const peer = new ProtocolPeer(
        {},
        { ...accountEnvironment, OTHERSIDE_ACP_LOGIN_SCENARIO: "slow-exchange" },
      );
      await peer.initialize(version);
      const started = await flow(peer);
      await peer.result("_otherside/sign_in_submit", {
        flowId: started.flowId,
        input: redirect(started).href,
      });
      await peer.wait(() =>
        peer.providerRequests.some((request) => request.operation === "exchange"),
      );
      await peer.result("_otherside/sign_in_cancel", { flowId: started.flowId });
      await status(peer, started.flowId, "cancelled");
      expect(providerStatus(await peer.result("_otherside/catalog"), "codex")).toBe(
        "unauthenticated",
      );
      expect(
        peer.frames.filter((frame) => frame.method === "_otherside/catalog_changed"),
      ).toHaveLength(0);
      await assertPrivate(peer);
    });

    test(`v${version} binds only loopback, rejects foreign callbacks and exchanges once`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      await peer.initialize(version);
      const started = await flow(peer);
      const foreignHost = redirect(started);
      foreignHost.hostname = "127.0.0.2";
      await expect(fetch(foreignHost, { signal: AbortSignal.timeout(500) })).rejects.toThrow();
      expect((await fetch(redirect(started, "foreign-state"))).status).toBe(400);
      expect(
        peer.providerRequests.filter((request) => request.operation === "exchange"),
      ).toHaveLength(0);
      const callbacks = await Promise.allSettled([
        fetch(redirect(started)),
        fetch(redirect(started)),
      ]);
      expect(
        callbacks.filter(
          (outcome) => outcome.status === "fulfilled" && outcome.value.status === 200,
        ),
      ).toHaveLength(1);
      await status(peer, started.flowId, "succeeded");
      expect(
        peer.providerRequests.filter((request) => request.operation === "exchange"),
      ).toHaveLength(1);
      await assertPrivate(peer);
    });

    test(`v${version} cancels on EOF and leaves no callback port bound`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      await peer.initialize(version);
      const started = await flow(peer);
      await assertPrivate(peer);
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: Number(redirect(started).port),
        fetch: () => new Response("free"),
      });
      server.stop(true);
      expect(await peer.child.exited).toBe(0);
    });

    test(`v${version} closes a pending callback on process shutdown`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      await peer.initialize(version);
      const started = await flow(peer);
      peer.child.kill("SIGTERM");
      expect(await peer.child.exited).toBe(143);
      await assertPrivate(peer);
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: Number(redirect(started).port),
        fetch: () => new Response("free"),
      });
      server.stop(true);
    });

    test(`v${version} rejects environment-only sign-out and invalid secret-bearing params safely`, async () => {
      const peer = new ProtocolPeer({}, { ...accountEnvironment, KIMI_API_KEY: secret });
      await peer.initialize(version);
      expect(await peer.request("_otherside/sign_out", { provider: "kimi" })).toMatchObject({
        error: { code: -32602, message: expect.stringContaining("environment") },
      });
      expect(
        await peer.request("_otherside/sign_in", { provider: secret, method: "api_key" }),
      ).toMatchObject({ error: { code: -32602 } });
      expect(
        await peer.request("_otherside/sign_in", { provider: "openai", method: "api_key" }),
      ).toMatchObject({ error: { code: -32602 } });
      await assertPrivate(peer);
    });
  }
});

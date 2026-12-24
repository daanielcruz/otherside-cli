import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import { buildHeaders } from "@/engine/providers/codex/fingerprint.ts";
import { buildCodexRequestMetadata } from "@/engine/providers/codex/metadata.ts";
import { translateRequestCodex } from "@/engine/providers/codex/translate.ts";
import { buildHttpBody } from "@/engine/providers/codex/transport/http.ts";
import { buildWsFrame, buildWsPrewarmFrame } from "@/engine/providers/codex/transport/ws-frames.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";

const MESSAGES: Message[] = [
  { role: "user", content: [{ type: "text", text: "check the parser" }] },
];

let root: string;
let previousConfig: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codex-access-programs-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
});

afterEach(() => {
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

function context(model: string): RequestContext {
  return {
    provider: "codex",
    model,
    effort: "high",
    permissionMode: "default",
    sessionId: "00000000-0000-4000-8000-00000000da01",
    cwd: root,
    turnId: "turn-fixture",
    agentic: true,
  } as RequestContext;
}

function request(model: string) {
  const ctx = context(model);
  const body = translateRequestCodex(ctx, MESSAGES, []) as Record<string, unknown>;
  const metadata = buildCodexRequestMetadata({
    ctx,
    installationId: "installation-fixture",
    mainSessionId: ctx.sessionId,
    mainThreadId: "thread-fixture",
    windowGeneration: 0,
    requestKind: "turn",
  });
  const headers = buildHeaders({
    bearer: "Bearer fixture-token",
    accountId: "account-fixture",
    requestMetadata: metadata,
    transport: "ws",
    model,
    wsKey: "fixture-websocket-key",
  });
  return {
    body,
    http: buildHttpBody(body, metadata),
    frame: buildWsFrame(body, metadata),
    prewarm: buildWsPrewarmFrame(body, metadata),
    headers,
    turnMetadata: JSON.parse(metadata.turnMetadataHeader) as Record<string, unknown>,
  };
}

describe("Codex access programs on a ChatGPT sign-in", () => {
  it.each([
    "gpt-6-sol-daybreak",
    "gpt-daybreak-blue-latest",
  ])("%s sends Sol with the Daybreak program in both transports", (model) => {
    const sent = request(model);
    for (const wire of [sent.http, sent.frame]) {
      expect(wire.model).toBe("gpt-6-sol");
      expect(wire.access_programs).toEqual({ cyber: "daybreak_blue" });
      const keys = Object.keys(wire);
      expect(keys.indexOf("access_programs")).toBe(keys.indexOf("client_metadata") + 1);
    }
    expect(sent.headers["x-codex-routing-hint"]).toBe("model=gpt-6-sol");
    expect(sent.turnMetadata.model).toBe("gpt-6-sol");
  });

  it("asks for the standard program on an ordinary model", () => {
    const sent = request("gpt-6.3-astra");
    expect(sent.http.model).toBe("gpt-6.3-astra");
    expect(sent.http.access_programs).toEqual({ cyber: "standard" });
    expect(sent.frame.access_programs).toEqual({ cyber: "standard" });
  });

  it("leaves the program off the warm-up frame", () => {
    const sent = request("gpt-6-sol-daybreak");
    expect(sent.prewarm.model).toBe("gpt-6-sol");
    expect(sent.prewarm.generate).toBe(false);
    expect("access_programs" in sent.prewarm).toBe(false);
  });

  it("names no program for a model outside the roster", () => {
    expect("access_programs" in request("gpt-unlisted").body).toBe(false);
  });
});

describe("Codex access programs on a Platform key", () => {
  it("sends no program", async () => {
    await saveFor("codex", {
      apiKey: "sk-test-fixture-key-da01",
      models: ["gpt-6.2-astra"],
      installationId: "install-fixture",
    });
    expect("access_programs" in request("gpt-6.2-astra").body).toBe(false);
  });
});

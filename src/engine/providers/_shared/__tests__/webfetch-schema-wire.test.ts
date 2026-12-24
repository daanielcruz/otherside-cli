import { describe, expect, it } from "bun:test";
import "@/engine/providers/bootstrap.ts";
import { geminiToolsToFunctionDeclarations } from "@/engine/providers/_shared/gemini-wire.ts";
import { translateRequestAnthropic } from "@/engine/providers/anthropic/translate.ts";
import { translateRequestAntigravity } from "@/engine/providers/antigravity/translate.ts";
import { WebFetch } from "@/engine/tools/builtins/webfetch.ts";
import type { ProviderToolDeclaration } from "@/engine/translator/types.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

// Property bytes and key order are part of the wire contract.
const URL_PROPERTY =
  '"url":{"description":"The URL to fetch content from","type":"string","format":"uri"}';
const OFFSET_PROPERTY =
  '"offset":{"description":"Character position in the page text to start reading from. Use it to read on through a page too long for one call, with the value the previous result gave.","type":"integer","minimum":0,"maximum":9007199254740991}';

const OFFSET_DESCRIPTION =
  "Character position in the page text to start reading from. Use it to read on through a page too long for one call, with the value the previous result gave.";
const CODE_ASSIST_PARAMETERS = `{"type":"OBJECT","properties":{"offset":{"type":"INTEGER","description":"${OFFSET_DESCRIPTION}","minimum":0,"maximum":9007199254740991},"url":{"type":"STRING","format":"uri","description":"The URL to fetch content from"}},"required":["url"]}`;

const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "fetch it" }] }];

const declaration: ProviderToolDeclaration = {
  name: WebFetch.schema.name,
  description: WebFetch.schema.description,
  input_schema: WebFetch.schema.inputSchema,
};

function context(provider: RequestContext["provider"], model: string): RequestContext {
  return {
    provider,
    model,
    effort: null,
    permissionMode: "default",
    sessionId: "webfetch-schema-wire",
    cwd: "/tmp",
    agentic: true,
  };
}

type GeminiRequest = {
  tools: Array<{ functionDeclarations: Array<{ name: string; parameters: unknown }> }>;
};

describe("WebFetch paging schema on the wire", () => {
  it("sends ordered url and optional offset properties without a prompt on the Anthropic wire", () => {
    const body = translateRequestAnthropic(context("anthropic", "claude-haiku-5-5"), messages, [
      declaration,
    ]) as { tools: Array<{ name: string; input_schema: unknown }> };
    const wire = JSON.stringify(body);

    expect(wire).toContain(URL_PROPERTY);
    expect(JSON.stringify(body.tools[0]!.input_schema)).toBe(
      `{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{${URL_PROPERTY},${OFFSET_PROPERTY}},"required":["url"],"additionalProperties":false}`,
    );
  });

  // CodeAssist accepts `format: "uri"` on a string parameter, so the sanitizer
  // keeps it and drops only the keywords Gemini schemas lack; the schema goes out
  // in the service's own encoding.
  it.each([
    "gemini-4-hydrogen",
    "claude-sonnet-5-5",
  ])("keeps the url format in the sanitized CodeAssist parameters for %s", (model) => {
    const request = translateRequestAntigravity(context("antigravity", model), messages, [
      declaration,
    ]) as GeminiRequest;
    const decl = request.tools[0]!.functionDeclarations[0]!;

    expect(decl.name).toBe("WebFetch");
    expect(JSON.stringify(decl.parameters)).toBe(CODE_ASSIST_PARAMETERS);
  });

  it("keeps the url format on the shared Gemini declarations", () => {
    const [entry] = geminiToolsToFunctionDeclarations([declaration]) as [
      { functionDeclarations: Array<{ parameters: unknown }> },
    ];

    expect(JSON.stringify(entry.functionDeclarations[0]!.parameters)).toBe(
      `{"type":"object","properties":{${URL_PROPERTY},${OFFSET_PROPERTY}},"required":["url"]}`,
    );
  });
});

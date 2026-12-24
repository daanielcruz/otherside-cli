import { describe, expect, it } from "bun:test";
import { CLI_CHANGELIST } from "@/engine/providers/antigravity/fingerprint.ts";
import {
  encodeRequestBody,
  memberSeparatorFor,
  writeJson,
} from "@/engine/providers/antigravity/wire-json.ts";

const GENERATE_REQUEST = {
  project: "fixture-project",
  requestId: "agent/conversation-fixture/1700000000000/trajectory-fixture/3",
  request: {
    contents: [
      { role: "user", parts: [{ text: 'Rename "a,b" to a, b,c' }] },
      {
        role: "model",
        parts: [
          {
            functionCall: {
              id: "call-1",
              name: "Edit",
              args: { edits: [[1, 2], ["x,y", ","], []], path: "/fixture/a,b.txt", options: {} },
            },
            thoughtSignature: "c2lnLA==",
          },
        ],
      },
      {
        role: "model",
        parts: [
          {
            functionResponse: {
              id: "call-1",
              name: "Edit",
              response: { output: 'done, 2 edits\n{"a","b"}' },
            },
          },
        ],
      },
    ],
    tools: [
      {
        functionDeclarations: [
          {
            name: "Edit",
            description: "Edit a file, then save it",
            parameters: {
              type: "OBJECT",
              properties: { path: { type: "STRING" }, edits: { type: "ARRAY" } },
              required: ["path", "edits"],
            },
          },
        ],
      },
    ],
    labels: { cascade_id: "conversation-fixture", last_step_index: "2" },
    generationConfig: {
      maxOutputTokens: 262144,
      thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" },
    },
    sessionId: "-3750763034362895579",
  },
  model: "gemini-4-carbon-high",
  userAgent: "antigravity",
  requestType: "agent",
};

const SPACED_GENERATE_REQUEST =
  '{"project":"fixture-project", ' +
  '"requestId":"agent/conversation-fixture/1700000000000/trajectory-fixture/3", ' +
  '"request":{"contents":[' +
  '{"role":"user", "parts":[{"text":"Rename \\"a,b\\" to a, b,c"}]}, ' +
  '{"role":"model", "parts":[{"functionCall":{"id":"call-1", "name":"Edit", ' +
  '"args":{"edits":[[1, 2], ["x,y", ","], []], "path":"/fixture/a,b.txt", "options":{}}}, ' +
  '"thoughtSignature":"c2lnLA=="}]}, ' +
  '{"role":"model", "parts":[{"functionResponse":{"id":"call-1", "name":"Edit", ' +
  '"response":{"output":"done, 2 edits\\n{\\"a\\",\\"b\\"}"}}}]}], ' +
  '"tools":[{"functionDeclarations":[{"name":"Edit", "description":"Edit a file, then save it", ' +
  '"parameters":{"type":"OBJECT", "properties":{"path":{"type":"STRING"}, "edits":{"type":"ARRAY"}}, ' +
  '"required":["path", "edits"]}}]}], ' +
  '"labels":{"cascade_id":"conversation-fixture", "last_step_index":"2"}, ' +
  '"generationConfig":{"maxOutputTokens":262144, ' +
  '"thinkingConfig":{"includeThoughts":true, "thinkingLevel":"HIGH"}}, ' +
  '"sessionId":"-3750763034362895579"}, ' +
  '"model":"gemini-4-carbon-high", "userAgent":"antigravity", "requestType":"agent"}';

describe("request body JSON", () => {
  it("puts a space after the comma for an odd build and nothing for an even one", () => {
    expect(memberSeparatorFor("1019769835")).toBe(", ");
    expect(memberSeparatorFor("1019359392")).toBe(",");
  });

  it("writes a generate request with one space after every separating comma, strings untouched", () => {
    expect(writeJson(GENERATE_REQUEST, ", ")).toBe(SPACED_GENERATE_REQUEST);
  });

  it("writes exactly what JSON.stringify writes when the separator is a bare comma", () => {
    const body = { ...GENERATE_REQUEST, absent: undefined, holes: [undefined, Number.NaN, null] };
    expect(writeJson(body, ",")).toBe(JSON.stringify(body));
  });

  it("writes the declared build's bodies with the separator its changelist calls for", () => {
    expect(CLI_CHANGELIST).toBe("1026970498");
    expect(encodeRequestBody(GENERATE_REQUEST)).toBe(JSON.stringify(GENERATE_REQUEST));
  });
});

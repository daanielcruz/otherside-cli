import { afterEach, expect, test } from "bun:test";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { scriptedProvider, turnEvents, turnHost } from "./turn-fixture.ts";

registerAllProviders();
const original = providers.get("xai");
afterEach(() => providers.register(original));

test("hosted search emits transcript dispatches and persists sources without local execution", async () => {
  const url = "https://x.com/example/status/12345";
  const hostedCall = {
    type: "custom_tool_call",
    id: "xs-1",
    name: "x_keyword_search",
    input: '{"query":"release"}',
    status: "completed",
  };
  const input = { source: "x", query: "release", hostedCall };
  const content = JSON.stringify({ source: "x", citations: [{ url }], results: [{ url }] });
  const scripted = scriptedProvider([
    [
      {
        kind: "tool_call_complete",
        id: "xs-1",
        name: "WebSearch",
        input,
        serverHandled: true,
        serverResult: { content, isError: false },
      },
      { kind: "text_delta", text: "Found a release." },
      { kind: "message_stop", stop_reason: "stop" },
    ],
  ]);
  providers.register(scripted.provider);
  const host = turnHost("hosted-search-turn");
  const events = await turnEvents(host, "Search X for a release");
  expect(scripted.calls()).toBe(1);
  expect(events.filter((event) => event.kind === "tool_dispatch_start")).toEqual([
    { kind: "tool_dispatch_start", id: "xs-1", name: "WebSearch", input },
  ]);
  expect(events.filter((event) => event.kind === "tool_dispatch_complete")).toEqual([
    { kind: "tool_dispatch_complete", id: "xs-1", name: "WebSearch", content, isError: false },
  ]);
  const calls = host.deps.session.messages
    .flatMap((message) => message.content)
    .filter((block) => block.type === "tool_use");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ id: "xs-1", input });
  const results = host.deps.session.messages
    .flatMap((message) => message.content)
    .filter((block) => block.type === "tool_result");
  expect(results).toEqual([{ type: "tool_result", tool_use_id: "xs-1", content }]);
  expect(JSON.stringify(results)).toContain(url);
});

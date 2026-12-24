import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Provider } from "@/engine/contract/types.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { Session, type SessionRecord } from "@/engine/session/record/index.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import * as tools from "@/engine/tools/registry.ts";
import { until } from "@/kernel/mcp/__tests__/stepped-clock.fixture.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import { scriptedProvider, turnEvents, turnHost } from "./turn-fixture.ts";

const LANTERN = "mcp__lantern__lantern_lookup";
let original: Provider;
let root = "";

beforeAll(() => {
  registerAllProviders();
  registerAllBuiltins();
  original = providers.get("xai");
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "turn-availability-"));
});

afterEach(() => {
  providers.register(original);
  tools.unregister(LANTERN);
  removeScratch(root);
});

/** A scripted provider that keeps the messages of every request it is sent. */
function recordingProvider(
  script: Parameters<typeof scriptedProvider>[0],
  onRequest: (count: number) => void = () => {},
): Message[][] {
  const requests: Message[][] = [];
  const scripted = scriptedProvider(script).provider;
  providers.register({
    ...scripted,
    translateRequest: (ctx, messages, declared) => {
      requests.push(structuredClone(messages));
      onRequest(requests.length);
      return scripted.translateRequest(ctx, messages, declared);
    },
  });
  return requests;
}

function noticeRecords(records: readonly SessionRecord[]): SessionRecord[] {
  return records.filter(
    (record) => record.type === "attachment" && record.attachment.type === "availability_notice",
  );
}

function textOf(messages: readonly Message[]): string {
  return messages
    .flatMap((message) => message.content)
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n");
}

function lanternTool(): Parameters<typeof tools.register>[0] {
  return {
    schema: {
      name: LANTERN,
      description: "Looks up a fictional lantern.",
      inputSchema: { type: "object", properties: {} },
    },
    run: async (call) => ({ tool_use_id: call.id, content: "lit" }),
  };
}

/** A turn host over a real session, in a fixture directory, so its records are written. */
function sessionHost(id: string): ReturnType<typeof turnHost> {
  const host = turnHost(id, { cwd: root, permissionMode: "yolo" });
  host.deps.session = new Session(id, root);
  return host;
}

test("a turn announces the set once, a tool that connects mid-turn is one notice at the end, and the next turn adds none", async () => {
  const requests = recordingProvider(
    [
      [
        {
          kind: "tool_call_complete",
          id: "call-1",
          name: "Read",
          input: { file_path: "/nonexistent" },
        },
        { kind: "message_stop", stop_reason: "tool_calls" },
      ],
      "Done.",
      "Done again.",
    ],
    (count) => {
      if (count === 1) tools.register(lanternTool());
    },
  );
  const host = sessionHost("turn-availability");

  await turnEvents(host, "Light the lanterns.");
  const [first, second] = requests;
  expect(textOf(first!).split("deferred tools are now available")).toHaveLength(2);
  expect(second!.slice(0, first!.length)).toEqual(first!);
  const added = textOf(second!.slice(first!.length));
  expect(added.split(LANTERN)).toHaveLength(2);
  expect(added).not.toContain("WebFetch");

  await turnEvents(host, "And once more.");
  const third = requests[2]!;
  expect(third.slice(0, second!.length)).toEqual(second!);
  expect(textOf(third.slice(second!.length))).not.toContain("system-reminder");
  await until(
    () => noticeRecords(host.deps.session.records).length === 2,
    "both notices to be recorded",
  );
});

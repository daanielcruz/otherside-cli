import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bash } from "@/engine/tools/builtins/bash.ts";
import { allSchemas } from "@/engine/tools/index.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { aliasNamesFor } from "@/engine/tools/registry.ts";
import { ask } from "@/kernel/channels/permission.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import type {
  ProtocolClient,
  ProtocolObject,
  ProtocolVersion,
} from "@/modes/acp/protocol/types.ts";
import { HistoryProjection } from "@/modes/acp/session/history.ts";
import { servePermissions } from "@/modes/acp/turn/permissions.ts";
import { TurnUpdates } from "@/modes/acp/turn/updates.ts";

registerAllBuiltins();

const TOOL_KINDS = [
  { name: "Read", kind: "read" },
  { name: "AnalyzeAudio", kind: "read" },
  { name: "GetGoal", kind: "read" },
  { name: "ListAgents", kind: "read" },
  { name: "CronList", kind: "read" },
  { name: "Edit", kind: "edit" },
  { name: "Write", kind: "edit" },
  { name: "NotebookEdit", kind: "edit" },
  { name: "GenerateImage", kind: "edit" },
  { name: "Bash", kind: "execute" },
  { name: "ComputerUse", kind: "execute" },
  { name: "Monitor", kind: "execute" },
  { name: "TaskStop", kind: "execute" },
  { name: "ToolSearch", kind: "search" },
  { name: "LSP", kind: "search" },
  { name: "WebFetch", kind: "fetch" },
  { name: "WebSearch", kind: "fetch" },
  { name: "PauseGoal", kind: "think" },
  { name: "CronDelete", kind: "delete" },
  { name: "Agent", kind: "other" },
  { name: "AskUserQuestion", kind: "other" },
  { name: "CronCreate", kind: "other" },
  { name: "EndConversation", kind: "other" },
  { name: "EnterWorktree", kind: "other" },
  { name: "ExitWorktree", kind: "other" },
  { name: "ListMcpResourcesTool", kind: "other" },
  { name: "ReadMcpResourceDirTool", kind: "other" },
  { name: "ReadMcpResourceTool", kind: "other" },
  { name: "ReportFindings", kind: "other" },
  { name: "ScheduleWakeup", kind: "other" },
  { name: "SendMessage", kind: "other" },
  { name: "Skill", kind: "other" },
  { name: "StructuredOutput", kind: "other" },
  { name: "WaitForMcpServers", kind: "other" },
  { name: "Workflow", kind: "other" },
];
const COMPATIBLE_TOOLS = [
  { name: "NotebookRead", kind: "read" },
  { name: "MultiEdit", kind: "edit" },
  { name: "Grep", kind: "search" },
  { name: "Glob", kind: "search" },
];
const OTHER_TOOLS = [
  { name: "mcp__test__Read", kind: "other" },
  { name: "mcp__test__execute", kind: "other" },
  { name: "TaskCreate", kind: "other" },
  { name: "TaskUpdate", kind: "other" },
  { name: "TaskList", kind: "other" },
  { name: "TaskGet", kind: "other" },
  { name: "UnknownTool", kind: "other" },
  { name: "toString", kind: "other" },
];
const workspace = join(import.meta.dir, "workspace");
const filePath = join(workspace, "file.ts");

function captureClient() {
  const frames: { method: string; params: ProtocolObject }[] = [];
  const client: ProtocolClient = {
    async notify(method, params) {
      frames.push({ method, params });
    },
    async request(method, params) {
      frames.push({ method, params });
      return { outcome: { outcome: "selected", optionId: "allow_once" } };
    },
  };
  return { client, frames };
}

async function permissionCall(options: {
  version: ProtocolVersion;
  name: string;
  input: unknown;
}): Promise<ProtocolObject> {
  const { version, name, input } = options;
  const { client, frames } = captureClient();
  const stop = servePermissions({
    client,
    version,
    sessionId: "session",
    signal: new AbortController().signal,
    update: async (update) => client.notify("session/update", { sessionId: "session", update }),
  });
  try {
    expect(
      await ask({
        toolName: name,
        toolCallId: "call",
        sessionId: "session",
        argsPreview: "test operation",
        input,
        rule: name,
        cwd: workspace,
      }),
    ).toEqual({ decision: "allow", updates: [] });
    const request = frames.find((frame) => frame.method === "session/request_permission");
    expect(request?.params.options).toEqual([
      { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
      { optionId: "allow_always", kind: "allow_always", name: "Always allow this operation" },
      { optionId: "reject_once", kind: "reject_once", name: "Deny" },
    ]);
    const subject = version === 2 ? request?.params.subject : request?.params;
    if (!isRecord(subject) || !isRecord(subject.toolCall)) throw new Error("Missing tool call");
    return subject.toolCall;
  } finally {
    stop();
  }
}

describe("ACP tool kinds", () => {
  test("covers every registered built-in identity", () => {
    expect(TOOL_KINDS.map((tool) => tool.name).sort()).toEqual(
      allSchemas.map((schema) => schema.name).sort(),
    );
  });

  for (const version of [1, 2] as const) {
    const tools = [
      ...TOOL_KINDS.flatMap((tool) => [
        tool,
        ...aliasNamesFor(tool.name).map((name) => ({ name, kind: tool.kind })),
      ]),
      ...COMPATIBLE_TOOLS,
      ...OTHER_TOOLS,
    ];
    test.each(tools)(`emits $kind for $name updates on protocol ${version}`, async ({
      name,
      kind,
    }) => {
      const { client, frames } = captureClient();
      const updates = new TurnUpdates("session", version, client, workspace);
      for (const event of [
        "tool_call_start",
        "tool_call_complete",
        "tool_dispatch_start",
      ] as const) {
        await updates.event({ kind: event, id: "call", name, input: {} });
        expect(frames.at(-1)?.params.update).toMatchObject({
          sessionUpdate:
            version === 1 && event === "tool_call_start" ? "tool_call" : "tool_call_update",
          toolCallId: "call",
          title: name,
          kind,
        });
      }
    });

    test.each(tools)(`emits $kind for $name permissions on protocol ${version}`, async ({
      name,
      kind,
    }) => {
      expect(await permissionCall({ version, name, input: {} })).toMatchObject({
        toolCallId: "call",
        title: name,
        kind,
        status: "pending",
        rawInput: {},
      });
    });
  }
});

describe("ACP tool locations", () => {
  const cases = [
    {
      name: "Read",
      input: { file_path: filePath, offset: 12 },
      locations: [{ path: filePath, line: 12 }],
    },
    {
      name: "Read",
      input: { file_path: join(workspace, "image.png") },
      locations: [{ path: join(workspace, "image.png") }],
    },
    {
      name: "Read",
      input: { file_path: join(workspace, "book.ipynb") },
      locations: [{ path: join(workspace, "book.ipynb") }],
    },
    { name: "NotebookRead", input: { notebook_path: filePath }, locations: [{ path: filePath }] },
    {
      name: "Edit",
      input: { file_path: filePath, old_string: "before", new_string: "after" },
      locations: [{ path: filePath }],
    },
    {
      name: "Write",
      input: { file_path: filePath, content: "after" },
      locations: [{ path: filePath }],
    },
    {
      name: "MultiEdit",
      input: { file_path: filePath, edits: [] },
      locations: [{ path: filePath }],
    },
    { name: "NotebookEdit", input: { notebook_path: filePath }, locations: [{ path: filePath }] },
    { name: "AnalyzeAudio", input: { file_path: filePath }, locations: [{ path: filePath }] },
    {
      name: "LSP",
      input: { filePath, line: 7, character: 1 },
      locations: [{ path: filePath, line: 7 }],
    },
    {
      name: "LSP",
      input: { filePath: "file.ts", line: 7, character: 1 },
      locations: [{ path: filePath, line: 7 }],
    },
    { name: "Read", input: { file_path: filePath, offset: -1 }, locations: [{ path: filePath }] },
    { name: "Read", input: { file_path: filePath, offset: 1.5 }, locations: [{ path: filePath }] },
  ];
  for (const version of [1, 2] as const) {
    test.each(
      cases,
    )(`includes $name locations in each input-bearing update on protocol ${version}`, async ({
      name,
      input,
      locations,
    }) => {
      const { client, frames } = captureClient();
      const updates = new TurnUpdates("session", version, client, workspace);
      for (const event of [
        "tool_call_start",
        "tool_call_complete",
        "tool_dispatch_start",
      ] as const) {
        await updates.event({ kind: event, id: "call", name, input });
        expect(frames.at(-1)?.params.update).toMatchObject({ locations });
      }
    });
    test.each(
      cases,
    )(`includes $name locations in permission requests on protocol ${version}`, async ({
      name,
      input,
      locations,
    }) => {
      expect(await permissionCall({ version, name, input })).toMatchObject({ locations });
    });
    test.each([
      {
        name: "NotebookEdit",
        input: { notebook_path: filePath },
        kind: "edit",
        locations: [{ path: filePath }],
      },
      {
        name: "LSP",
        input: { filePath: "file.ts", line: 7 },
        kind: "search",
        locations: [{ path: filePath, line: 7 }],
      },
    ])("keeps $name file metadata on replayed calls", async ({ name, input, kind, locations }) => {
      const projection = new HistoryProjection({
        sessionId: "session",
        version,
        cwd: workspace,
        images: "inline",
        sidechain: false,
        fromStart: true,
        subagents: new Map(),
      });
      const [item] = projection.records(
        [
          {
            type: "tool_call",
            ts: "2026-01-01T00:00:00.000Z",
            tool_name: name,
            call_id: "call",
            args: input,
          },
        ],
        "line",
      );
      expect(item?.update).toMatchObject({ kind, locations });
    });
    test.each([
      { name: "Read", input: undefined },
      { name: "Read", input: { file_path: "" } },
      { name: "Read", input: { file_path: 42 } },
      { name: "Read", input: { file_path: filePath, offset: "12" } },
      { name: "Bash", input: { file_path: filePath, command: "true" } },
      { name: "mcp__test__Read", input: { file_path: filePath } },
    ])(`does not invent file locations for $name on protocol ${version}`, async ({
      name,
      input,
    }) => {
      const { client, frames } = captureClient();
      const updates = new TurnUpdates("session", version, client, workspace);
      const event: AgentEvent = { kind: "tool_call_complete", id: "call", name, input };
      await updates.event(event);
      const update = frames.at(-1)?.params.update;
      if (!isRecord(update)) throw new Error("Missing update");
      if (name === "Read" && isRecord(input) && input.file_path === filePath)
        expect(update.locations).toEqual([{ path: filePath }]);
      else expect(update.locations).toBeUndefined();
    });
  }
});

describe("ACP command edits", () => {
  test("report the files a command edited in place as changes on protocol 2", async () => {
    const root = mkdtempSync(join(tmpdir(), "otherside-acp-command-edits-"));
    const previousCwd = getTrackedCwd();
    setTrackedCwd(root);
    try {
      const edited = join(root, "notes.txt");
      writeFileSync(edited, "alpha\n");
      const command = "perl -i -pe 's/alpha/beta/' notes.txt && echo done > other.txt";
      const result = await Bash.run(
        { id: "call", name: "Bash", input: { command, dangerouslyDisableSandbox: true } },
        {
          provider: "anthropic",
          model: "claude-opus-5-5",
          effort: null,
          permissionMode: "yolo",
          sessionId: "command-edits",
          cwd: root,
          parentThreadId: "command-edits",
          agentOwnerId: "command-edits",
        },
      );
      expect(readFileSync(edited, "utf8")).toBe("beta\n");
      const content = typeof result.content === "string" ? result.content : "";
      for (const version of [1, 2] as const) {
        const { client, frames } = captureClient();
        const updates = new TurnUpdates("session", version, client, root);
        await updates.event({
          kind: "tool_dispatch_complete",
          id: "call",
          name: "Bash",
          content,
          isError: result.is_error === true,
          ...(result.meta ? { meta: result.meta } : {}),
        });
        const update = frames.at(-1)?.params.update;
        if (!isRecord(update) || !Array.isArray(update.content)) throw new Error("Missing update");
        expect(update.content.filter((entry) => isRecord(entry) && entry.type === "diff")).toEqual(
          version === 2
            ? [
                {
                  type: "diff",
                  changes: [{ operation: "modify", path: edited, fileType: "text" }],
                },
              ]
            : [],
        );
      }
    } finally {
      setTrackedCwd(previousCwd);
      removeScratch(root);
    }
    // The first command in a process prepares its shell.
  }, 30_000);
});

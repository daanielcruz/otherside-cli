import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendRecord, loadSessionForResume } from "@/engine/session/persist.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import { Session } from "@/engine/session/record/state.ts";
import { hydrateSessionFromRecords } from "@/engine/session/resume.ts";
import { activeDeferredToolNames, clearDeferredAnnouncements } from "@/engine/tools/deferred.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { get as registeredTool } from "@/engine/tools/registry.ts";
import { setActivePasteStore } from "@/kernel/std/paste/registry.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { PasteStore } from "@/kernel/std/types/paste.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { Glyph } from "@/ui/theme/theme.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";
import { renderSettledEntries } from "@/ui/transcript/string-view-transcript.ts";

const TS = "2026-01-01T00:00:00.000Z";
const RETIRED_TOOL = "TaskOutput";
const RETRIEVAL_RESULT = [
  "<retrieval_status>success</retrieval_status>",
  "",
  "<task_id>bg-fixture</task_id>",
  "<task_type>local_bash</task_type>",
  "<status>completed</status>",
  "<exit_code>0</exit_code>",
  "",
  "<output>",
  "fixture build finished",
  "</output>",
].join("\n");

const RECORDS: SessionRecord[] = [
  { type: "user_message", ts: TS, content: "check the fixture build" },
  {
    type: "tool_call",
    ts: TS,
    call_id: "call_search",
    tool_name: "ToolSearch",
    args: { query: `select:${RETIRED_TOOL}` },
  },
  {
    type: "tool_result",
    ts: TS,
    call_id: "call_search",
    result: [{ type: "tool_reference", tool_name: RETIRED_TOOL }],
    is_error: false,
  },
  {
    type: "tool_call",
    ts: TS,
    call_id: "call_output",
    tool_name: RETIRED_TOOL,
    args: { task_id: "bg-fixture", block: true },
  },
  {
    type: "tool_result",
    ts: TS,
    call_id: "call_output",
    result: RETRIEVAL_RESULT,
    is_error: false,
  },
  {
    type: "tool_call",
    ts: TS,
    call_id: "call_alias",
    tool_name: "BashOutput",
    args: { bash_id: "bg-fixture" },
  },
  {
    type: "tool_result",
    ts: TS,
    call_id: "call_alias",
    result: RETRIEVAL_RESULT,
    is_error: false,
  },
  { type: "assistant_message", ts: TS, content: "The fixture build finished." },
];

let base: string;
let savedConfigDir: string | undefined;

beforeAll(() => {
  registerAllBuiltins();
});

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "otherside-retired-tool-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
});

afterEach(() => {
  clearDeferredAnnouncements();
  // Hydration installs its paste store process-wide; a later file must not receive this stub.
  setActivePasteStore(null);
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(base);
});

async function recordedSession(): Promise<SessionRecord[]> {
  const cwd = join(base, "repo");
  mkdirSync(cwd);
  const recorded = new Session("retired-tool-session", cwd);
  for (const record of RECORDS) await appendRecord(recorded, record);
  return (await loadSessionForResume(recorded.id, cwd)).records;
}

function resumed(records: SessionRecord[]): Session {
  const session = new Session("current-session");
  const pasteStore = {} as PasteStore;
  hydrateSessionFromRecords({
    session,
    id: "retired-tool-session",
    records,
    usageRecords: [],
    chainHead: null,
    pasteStoreRef: { current: pasteStore },
    createPasteStore: () => pasteStore,
  });
  return session;
}

describe("a recorded session that called a tool no longer offered", () => {
  it("is not offered under its own name or its legacy names", () => {
    for (const name of [
      RETIRED_TOOL,
      "AgentOutputTool",
      "BashOutputTool",
      "AgentOutput",
      "BashOutput",
    ]) {
      expect(registeredTool(name)).toBeUndefined();
    }
  });

  it("loads every recorded call and result", async () => {
    const records = await recordedSession();

    expect(records.map((record) => record.type)).toEqual(RECORDS.map((record) => record.type));
  });

  it("resumes with the old calls and results in the model context, without loading the tool", async () => {
    const session = resumed(await recordedSession());
    const blocks = session.messages.flatMap((message) =>
      Array.isArray(message.content) ? message.content : [],
    );

    expect(blocks).toContainEqual(
      expect.objectContaining({
        type: "tool_use",
        id: "call_output",
        name: RETIRED_TOOL,
        input: { task_id: "bg-fixture", block: true },
      }),
    );
    expect(JSON.stringify(blocks)).toContain("fixture build finished");
    expect(activeDeferredToolNames()).not.toContain(RETIRED_TOOL);
  });

  it("renders each old call under its recorded name with its recorded output", async () => {
    const records = await recordedSession();
    const lines = renderSettledEntries(
      100,
      mapTranscriptEntries(sessionRecordsToTranscript(records)),
      "verbose",
    ).map((line) => stripAnsi(line).trimEnd());

    expect(lines).toContain(`${Glyph.bullet} ${RETIRED_TOOL}`);
    expect(lines).toContain(`${Glyph.bullet} BashOutput(bash_id=bg-fixture)`);
    expect(lines.filter((line) => line.trim() === "fixture build finished")).toHaveLength(2);
    expect(lines).toContain(`${Glyph.bullet} The fixture build finished.`);
  });
});

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clear as clearBackgroundTasks,
  setRoute,
  startTask,
} from "@/engine/background/tasks/background.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { commandForkPrompt } from "@/engine/session/command-invocation.ts";
import type { SessionRecord } from "@/engine/session/index.ts";
import { appendAgentRecordRaw } from "@/engine/session/persist.ts";
import { nowIso } from "@/engine/session/record/index.ts";
import { loadSubagentTranscript } from "@/engine/session/transcript/subagent-transcript.ts";
import { dispatch } from "@/store/app-store/index.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { StringViewPrompt } from "@/ui/input/string-view-prompt.ts";
import { Glyph } from "@/ui/theme/theme.ts";
import { renderSettledEntries } from "@/ui/transcript/entry-lines.ts";
import { projectAgentTranscript } from "@/ui/transcript/stream/agent-transcript-projection.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";

const WIDTH = 100;
const NOOP_CONTEXT = { requestRender() {}, pushFocus() {}, popFocus() {} };
const ARGS = "keep short and updated, remova useless and outdated";
const ANSWER = "Pruned two stale memories.";

/** A command agent's records as its document reads them; on disk each is marked a sidechain. */
function forkRecords(opening: string, isSidechain = false): SessionRecord[] {
  const marked = isSidechain ? { isSidechain: true } : {};
  return [
    { type: "user_message", ts: nowIso(), content: opening, ...marked },
    { type: "assistant_message", ts: nowIso(), content: ANSWER, ...marked },
  ];
}

/** The rows a command agent's document paints, blank spacer rows dropped. */
function forkView(records: SessionRecord[]): string[] {
  const { entries } = projectAgentTranscript(records, false);
  return renderSettledEntries(WIDTH, mapTranscriptEntries(entries), "compact")
    .map((row) => stripAnsi(row).trimEnd())
    .filter((row) => row.length > 0);
}

describe("a command agent's document", () => {
  const openings = [
    commandForkPrompt({ name: "dream", args: ARGS }),
    commandForkPrompt({ name: "dream", args: "" }),
    `<command-name>dream</command-name>\n${ARGS}`,
  ];

  for (const opening of openings) {
    it(`starts at the agent's own work, its brief unshown: ${JSON.stringify(opening)}`, () => {
      expect(forkView(forkRecords(opening))).toEqual([`${Glyph.bullet} ${ANSWER}`]);
    });
  }

  it("keeps a typed message that only mentions a command", () => {
    const rows = forkView(forkRecords("please rerun /dream on the notes"));

    expect(rows[0]).toBe("❯ please rerun /dream on the notes");
  });
});

describe("the promptbar over a command agent's document", () => {
  let prompt: StringViewPrompt;

  beforeEach(() => {
    registerAllProviders();
    const task = startTask({
      parentToolCallId: "command-fork:dream",
      agentName: "dream",
      agentId: "dream",
      commandName: "dream",
      description: `/dream ${ARGS}`.slice(0, 49),
      isBackgrounded: true,
      lifecycleMode: "detached",
    });
    setRoute(task.id, { provider: "zai", model: "glm-5.3-flash" }, "max");
    dispatch({ type: "view/setViewingAgent", id: task.id });
    prompt = new StringViewPrompt();
    prompt.mount(NOOP_CONTEXT);
  });

  afterEach(() => {
    prompt.unmount();
    dispatch({ type: "view/setViewingAgent", id: null });
    clearBackgroundTasks();
  });

  it("names the command on the top rule and addresses it as @command", () => {
    const [topRule = "", standIn = ""] = prompt.render(WIDTH).map(stripAnsi);

    expect(topRule).toEndWith("─ dream - GLM-5.3-Flash Max ─");
    expect(standIn).toContain("Message @dream…");
  });
});

describe("a command agent's document reopened from disk", () => {
  let root: string;
  let previous: string | undefined;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "otherside-command-fork-view-"));
    previous = process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
    process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = root;
  });

  afterEach(async () => {
    if (previous === undefined) delete process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
    else process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });

  it("starts a transcript saved with the untagged opening at the agent's own work", async () => {
    const ref = { cwd: join(root, "cwd"), sessionId: "saved-session", agentId: "dream" };
    for (const record of forkRecords(`<command-name>dream</command-name>\n${ARGS}`, true)) {
      await appendAgentRecordRaw(ref, record);
    }

    const records = await loadSubagentTranscript({
      cwd: ref.cwd,
      sessionId: ref.sessionId,
      forkId: ref.agentId,
    });
    expect(forkView(records)).toEqual([`${Glyph.bullet} ${ANSWER}`]);
  });
});

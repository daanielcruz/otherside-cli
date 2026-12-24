import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as nodeFiles from "node:fs";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import * as files from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@/engine/queue/index.ts";
import { appendRawLine, appendRecord } from "@/engine/session/append.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { Session } from "@/engine/session/record/state.ts";
import { loadSessionForResume } from "@/engine/session/resume-load.ts";
import { rewindConversation } from "@/engine/session/rewind.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { Read } from "@/engine/tools/builtins/read/read.ts";
import {
  clearReadStateForScope,
  MAIN_SCOPE,
  readSetContains,
  recordFileView,
} from "@/engine/tools/builtins/read/state.ts";
import {
  activeDeferredToolNames,
  announceDeferredTool,
  clearDeferredAnnouncements,
} from "@/engine/tools/deferred.ts";
import { deferredSchemas } from "@/engine/tools/index.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import * as secureFiles from "@/kernel/std/fs/secure-fs.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { BrokerHandle, RequestContext } from "@/kernel/std/types/request.ts";

let root: string;
let oldConfig: string | undefined;
let agent: Agent;
let session: Session;
const broker: BrokerHandle = {
  read: () => ({
    provider: "anthropic",
    model: "claude-sonnet-5",
    effort: "high",
    permissionMode: "default",
    multiProvider: false,
    fastMode: false,
  }),
  dispatch: () => {},
};
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "conversation-rewind-"));
  oldConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  session = new Session(crypto.randomUUID(), root);
  agent = new Agent({ session, broker, config: DEFAULT_CONFIG });
});
afterEach(() => {
  clearDeferredAnnouncements();
  clearReadStateForScope(MAIN_SCOPE);
  agent.dispose();
  if (oldConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = oldConfig;
  removeScratch(root);
});

async function conversation(): Promise<string> {
  const anchor = crypto.randomUUID();
  await appendRecord(session, {
    type: "user_message",
    ts: new Date().toISOString(),
    content: "kept",
  });
  await appendRecord(session, {
    type: "user_message",
    ts: new Date().toISOString(),
    uuid: anchor,
    content: "removed",
  });
  session.messages.push(...sessionRecordsToMessages(session.records));
  return anchor;
}

for (const phase of ["before", "after", "close"])
  test(`rewind observes its ${phase} truncation failure boundary`, async () => {
    const anchor = await conversation();
    const path = sessionPathForCwd(root, session.id);
    const bytes = readFileSync(path, "utf8");
    const memory = JSON.stringify(session.messages);
    const open = files.open;
    const hook = spyOn(files, "open").mockImplementation(async (...args) => {
      if (String(args[0]) === path && args[1] === "r+" && phase === "before")
        throw new Error("fixture open failure");
      const handle = await open(...args);
      if (String(args[0]) === path && args[1] === "r+") {
        if (phase === "after") {
          const truncate = handle.truncate;
          handle.truncate = async (size) => {
            await truncate.call(handle, size);
            throw new Error("fixture after truncate");
          };
        }
        if (phase === "close") {
          const close = handle.close;
          handle.close = async () => {
            await close.call(handle);
            throw new Error("fixture close failure");
          };
        }
      }
      return handle;
    });
    let outcome;
    try {
      outcome = await rewindConversation(
        { session, agent, broker, runtimeConfig: DEFAULT_CONFIG },
        anchor,
      );
    } finally {
      hook.mockRestore();
    }
    expect(outcome.committed).toBe(phase !== "before");
    if (phase === "before") {
      expect(JSON.stringify(session.messages)).toBe(memory);
      expect(readFileSync(path, "utf8")).toBe(bytes);
    } else {
      expect(JSON.stringify(session.messages)).not.toContain("removed");
      expect(readFileSync(path, "utf8")).not.toContain("removed");
    }
  });

for (const refuse of [false, true])
  test(`concurrent appends retain their chain and memory when rewind refuses ${refuse}`, async () => {
    const anchor = await conversation();
    const originalHead = session.chain.headUuid;
    const keptHead = session.records[0];
    const parent = keptHead && "uuid" in keptHead ? keptHead.uuid : undefined;
    const path = sessionPathForCwd(root, session.id);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const open = files.open;
    const hook = spyOn(files, "open").mockImplementation(async (...args) => {
      if (String(args[0]) === path && args[1] === "r+") {
        entered.resolve();
        await release.promise;
        if (refuse) throw new Error("fixture refusal");
      }
      return open(...args);
    });
    const rewind = rewindConversation(
      { session, agent, broker, runtimeConfig: DEFAULT_CONFIG },
      anchor,
    );
    await entered.promise;
    const uuid = crypto.randomUUID();
    const append = appendRecord(session, {
      type: "attachment",
      ts: new Date().toISOString(),
      uuid,
      attachment: { type: "fixture_append", text: "arrived while rewinding" },
    });
    release.resolve();
    try {
      expect((await rewind).committed).toBe(!refuse);
      await append;
    } finally {
      hook.mockRestore();
    }
    const rows = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line): { uuid?: string; parentUuid?: string | null } => JSON.parse(line));
    expect(rows.at(-1)).toMatchObject({ uuid, parentUuid: refuse ? originalHead : parent });
    expect(session.records.some((record) => "uuid" in record && record.uuid === uuid)).toBe(true);
    expect(session.chain.headUuid).toBe(uuid);
    const loaded = await loadSessionForResume(session.id, root);
    expect(loaded.chainHead).toBe(uuid);
    expect(loaded.records).toEqual(session.records);
    const seen = new Set<string>();
    for (const row of rows) {
      if (row.parentUuid) expect(seen.has(row.parentUuid)).toBe(true);
      if (row.uuid) seen.add(row.uuid);
    }
  });

for (const failure of [false, true])
  test(`post-truncate repair keeps complete records and reports repair failure ${failure}`, async () => {
    const anchor = await conversation();
    const path = sessionPathForCwd(root, session.id);
    await appendRawLine(
      path,
      JSON.stringify({ type: "ai-title", aiTitle: "saved title", sessionId: session.id }),
    );
    const anchorOffset = readFileSync(path, "utf8").indexOf("\n") + 1;
    const open = files.open;
    const hook = spyOn(files, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]) === path && args[1] === "r+") {
        handle.write = async () => {
          const buffer = Buffer.from("{partial");
          await handle.writev([buffer], anchorOffset);
          throw new Error("fixture partial tail write");
        };
      }
      return handle;
    });
    const repair = failure
      ? spyOn(secureFiles, "atomicWriteFileSync").mockImplementation(() => {
          throw new Error("fixture repair failure");
        })
      : null;
    let outcome;
    try {
      outcome = await rewindConversation(
        { session, agent, broker, runtimeConfig: DEFAULT_CONFIG },
        anchor,
      );
    } finally {
      hook.mockRestore();
      repair?.mockRestore();
    }
    expect(outcome.committed).toBe(true);
    if (!outcome.committed) throw new Error("Expected commit");
    expect(outcome.warnings.length).toBeGreaterThan(0);
    expect(JSON.stringify(session.records)).not.toContain("removed");
    expect(readFileSync(path, "utf8")).not.toContain("removed");
    if (!failure) expect(readFileSync(path, "utf8")).toContain("saved title");
    const uuid = crypto.randomUUID();
    await appendRecord(session, {
      type: "assistant_message",
      ts: new Date().toISOString(),
      uuid,
      content: "after repair",
    });
    const loaded = await loadSessionForResume(session.id, root);
    expect(loaded.records.some((record) => "uuid" in record && record.uuid === uuid)).toBe(true);
  });

test("a record committed before the rewind slot survives its bounded cut and repair", async () => {
  const anchor = await conversation();
  const path = sessionPathForCwd(root, session.id);
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const held = enqueueWrite(path, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const uuid = crypto.randomUUID();
  const append = appendRecord(session, {
    type: "assistant_message",
    ts: new Date().toISOString(),
    uuid,
    content: "later completion",
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const rewind = rewindConversation(
    { session, agent, broker, runtimeConfig: DEFAULT_CONFIG },
    anchor,
  );
  release.resolve();
  await held;
  await append;
  expect((await rewind).committed).toBe(true);
  expect(session.chain.headUuid).toBe(uuid);
  expect(session.records.some((record) => "uuid" in record && record.uuid === uuid)).toBe(true);
  const loaded = await loadSessionForResume(session.id, root);
  expect(loaded.records.map((record) => record.type)).toEqual(
    session.records.map((record) => record.type),
  );
  expect(loaded.chainHead).toBe(uuid);
  expect(JSON.stringify(loaded.records)).toContain("later completion");
  expect(JSON.stringify(loaded.records)).not.toContain("removed");
});

test("failure inspection never replaces the original truncation cause", async () => {
  const anchor = await conversation();
  const path = sessionPathForCwd(root, session.id);
  const open = files.open;
  const hook = spyOn(files, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (String(args[0]) === path && args[1] === "r+")
      handle.truncate = async () => {
        throw new Error("original truncation error");
      };
    return handle;
  });
  const stat = spyOn(nodeFiles, "statSync").mockImplementation(() => {
    throw new Error("inspection error");
  });
  const { truncateRewoundTail } = await import("@/engine/session/rewind.ts");
  try {
    await expect(
      truncateRewoundTail(session, {
        anchorUuid: anchor,
        preservedFromByte: readFileSync(path).length,
      }),
    ).rejects.toThrow("original truncation error");
  } finally {
    hook.mockRestore();
    stat.mockRestore();
  }
});

for (const refusal of ["reduced", "missing-file", "unknown-anchor"])
  test(`the ${refusal} refusal retains the real chain head`, async () => {
    const anchor = await conversation();
    const head = session.chain.headUuid;
    if (refusal === "reduced") session.recordsArePartial = true;
    if (refusal === "missing-file") rmSync(sessionPathForCwd(root, session.id));
    expect(
      (
        await rewindConversation(
          { session, agent, broker, runtimeConfig: DEFAULT_CONFIG },
          refusal === "unknown-anchor" ? crypto.randomUUID() : anchor,
        )
      ).committed,
    ).toBe(false);
    expect(session.chain.headUuid).toBe(head);
  });

test("reduced sessions refuse rewind before mutating memory or file", async () => {
  const anchor = await conversation();
  session.recordsArePartial = true;
  const path = sessionPathForCwd(root, session.id);
  const bytes = readFileSync(path, "utf8");
  const memory = JSON.stringify(session.messages);
  expect(
    await rewindConversation({ session, agent, broker, runtimeConfig: DEFAULT_CONFIG }, anchor),
  ).toMatchObject({ committed: false, reason: expect.stringContaining("reduced") });
  expect(JSON.stringify(session.messages)).toBe(memory);
  expect(readFileSync(path, "utf8")).toBe(bytes);
});

async function search(callId: string, toolName: string): Promise<void> {
  await appendRecord(session, {
    type: "tool_call",
    ts: new Date().toISOString(),
    call_id: callId,
    tool_name: "ToolSearch",
    args: { query: `select:${toolName}` },
  });
  await appendRecord(session, {
    type: "tool_result",
    ts: new Date().toISOString(),
    call_id: callId,
    result: [{ type: "tool_reference", tool_name: toolName }],
    is_error: false,
  });
}

test("a rewind unloads the tools only the removed turns had loaded", async () => {
  const [kept, cut, carried] = deferredSchemas().map((schema) => schema.name);
  if (kept === undefined || cut === undefined || carried === undefined)
    throw new Error("needs three deferred tools");
  // Loaded before a compaction dropped its record: nothing in the cut removes it.
  announceDeferredTool(carried);
  await appendRecord(session, {
    type: "user_message",
    ts: new Date().toISOString(),
    content: "kept",
  });
  await search("call_kept", kept);
  announceDeferredTool(kept);
  const anchor = crypto.randomUUID();
  await appendRecord(session, {
    type: "user_message",
    ts: new Date().toISOString(),
    uuid: anchor,
    content: "removed",
  });
  await search("call_cut", cut);
  await search("call_kept_again", kept);
  announceDeferredTool(cut);

  const outcome = await rewindConversation(
    { session, agent, broker, runtimeConfig: DEFAULT_CONFIG },
    anchor,
  );

  expect(outcome.committed).toBe(true);
  expect(activeDeferredToolNames().toSorted()).toEqual([carried, kept].toSorted());
});

async function recordCall(callId: string, tool: string, path: string, result: string) {
  await appendRecord(session, {
    type: "tool_call",
    ts: new Date().toISOString(),
    call_id: callId,
    tool_name: tool,
    args: { file_path: path },
  });
  await appendRecord(session, {
    type: "tool_result",
    ts: new Date().toISOString(),
    call_id: callId,
    result,
    is_error: false,
  });
}

async function readFile(callId: string, path: string): Promise<string> {
  const ctx = {
    ...broker.read(),
    sessionId: session.id,
    cwd: root,
  } as unknown as RequestContext;
  const { content } = await Read.run({ id: callId, name: "Read", input: { file_path: path } }, ctx);
  return String(content);
}

async function rewindToNewTurn(during: () => Promise<void>): Promise<void> {
  const anchor = crypto.randomUUID();
  await appendRecord(session, {
    type: "user_message",
    ts: new Date().toISOString(),
    uuid: anchor,
    content: "removed",
  });
  await during();
  const outcome = await rewindConversation(
    { session, agent, broker, runtimeConfig: DEFAULT_CONFIG },
    anchor,
  );
  expect(outcome.committed).toBe(true);
}

test("a file only removed turns read is shown again in full", async () => {
  const path = join(root, "notes.md");
  writeFileSync(path, "alpha\nbeta");
  let shown = "";
  await rewindToNewTurn(async () => {
    shown = await readFile("call_removed", path);
    await recordCall("call_removed", "Read", path, shown);
  });

  expect(shown).toContain("alpha");
  expect(await readFile("call_again", path)).toBe(shown);
});

test("a file the kept turns read still counts as read after a rewind", async () => {
  const path = join(root, "kept.md");
  writeFileSync(path, "alpha");
  await recordCall("call_kept", "Read", path, await readFile("call_kept", path));
  await rewindToNewTurn(async () => {});

  expect(readSetContains(MAIN_SCOPE, path)).toBe(true);
});

test("a file removed turns changed after a kept edit has to be read again", async () => {
  const path = join(root, "edited.md");
  writeFileSync(path, "first edit");
  await recordCall("call_kept", "Edit", path, "ok");
  await rewindToNewTurn(async () => {
    writeFileSync(path, "second edit");
    const later = new Date(Date.now() + 5_000);
    utimesSync(path, later, later);
  });

  expect(readSetContains(MAIN_SCOPE, path)).toBe(false);
});

test("a file only a removed command printed no longer counts as read", async () => {
  const path = join(root, "printed.md");
  writeFileSync(path, "alpha");
  await rewindToNewTurn(async () => {
    recordFileView(MAIN_SCOPE, path, { content: "alpha" });
  });

  expect(readSetContains(MAIN_SCOPE, path)).toBe(false);
});

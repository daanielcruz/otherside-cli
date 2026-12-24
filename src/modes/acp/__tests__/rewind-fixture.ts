import { spyOn } from "bun:test";
import * as files from "node:fs/promises";
import { Agent } from "@/engine/queue/index.ts";
import { appendRawLine, appendRecord } from "@/engine/session/append.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import type { Session } from "@/engine/session/record/state.ts";
import { announceDeferredTool } from "@/engine/tools/deferred.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

const sessions = new Map<string, Session>();
const runTurn = Agent.prototype.runTurn;
Agent.prototype.runTurn = async function* (input, directive) {
  sessions.set(this.deps.session.id, this.deps.session);
  yield* runTurn.call(this, input, directive);
};
let failure = "none";
let release: (() => void) | undefined;
process.on("message", (message: unknown) => {
  if (!isRecord(message) || message.kind !== "rewind-fixture") return;
  void (async () => {
    if (message.action === "release") {
      release?.();
      return;
    }
    const session = sessions.get(String(message.sessionId));
    if (!session) throw new Error("Missing fixture session");
    if (message.action === "partial") session.recordsArePartial = true;
    else if (message.action === "restore-full") session.recordsArePartial = false;
    else if (message.action === "discover") announceDeferredTool("WebFetch");
    else if (message.action === "title")
      await appendRawLine(
        sessionPathForCwd(session.storageCwd, session.id),
        JSON.stringify({ type: "ai-title", title: "Fixture title" }),
      );
    else if (message.action === "record") {
      await appendRecord(session, {
        type: "user_message",
        ts: new Date().toISOString(),
        uuid: String(message.messageId),
        content: "invalid anchor",
        ...(message.sidechain === true ? { isSidechain: true } : { isMeta: true }),
      });
    } else if (message.action === "compact") {
      await appendRecord(session, {
        type: "compaction_mark",
        ts: new Date().toISOString(),
        summary_ref: "fixture compact summary",
        trigger: "manual",
      });
    } else if (message.action === "injections") {
      const prior = session.records.find((record) => record.type === "user_message");
      session.systemInjections.push(
        {
          kind: "queued",
          ts: new Date().toISOString(),
          text: "surviving queued injection",
          afterUuid: prior && "uuid" in prior ? (prior.uuid ?? null) : null,
        },
        { kind: "delivered", ts: new Date().toISOString(), afterUuid: session.chain.headUuid },
      );
      const { rewriteSystemInjectionLog } = await import(
        "@/engine/session/system-injection-store.ts"
      );
      await rewriteSystemInjectionLog(session);
    } else if (message.action === "snapshot") {
      process.send?.({
        kind: "provider-request",
        operation: "rewind-snapshot",
        records: session.records,
        messages: session.messages,
      });
      return;
    } else failure = String(message.action);
    process.send?.({ kind: "provider-request", operation: `rewind-${String(message.action)}` });
  })().catch((error: unknown) => {
    process.stderr.write(`Rewind fixture: ${String(error)}\n`);
  });
});
const open = files.open;
spyOn(files, "open").mockImplementation(async (...args) => {
  if (args[1] === "r+" && String(args[0]).endsWith(".jsonl")) {
    if (failure === "before") throw new Error("fixture open failure");
    if (failure === "hold") {
      await new Promise<void>((resolve) => {
        release = resolve;
        process.send?.({ kind: "provider-request", operation: "rewind-held" });
      });
      failure = "none";
    }
    const handle = await open(...args);
    if (failure === "after") {
      const truncate = handle.truncate;
      handle.truncate = async (size) => {
        await truncate.call(handle, size);
        throw new Error("fixture after truncate");
      };
    }
    if (failure === "tail")
      handle.write = async () => {
        throw new Error("fixture tail write failure");
      };
    if (failure === "close") {
      const close = handle.close;
      handle.close = async () => {
        await close.call(handle);
        throw new Error("fixture close failure");
      };
    }
    return handle;
  }
  return open(...args);
});
const writeFile = files.writeFile;
spyOn(files, "writeFile").mockImplementation(async (...args) => {
  if (failure === "injection-failure" && String(args[0]).endsWith("system-injections.jsonl"))
    throw new Error("fixture injection log failure");
  return writeFile(...args);
});

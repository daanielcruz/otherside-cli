import { beforeAll, describe, expect, it, spyOn } from "bun:test";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { appendCompactDirective } from "@/engine/session/compact/summary.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { resolveSessionBrokerState } from "@/engine/session/state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

beforeAll(() => registerAllProviders());

import { mkdtempSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translateResponseAnthropic } from "@/engine/providers/anthropic/translate.ts";
import { createTurnErrorSink } from "@/engine/queue/turn/turn-error.ts";
import { appendRecord } from "@/engine/session/append.ts";
import { loadSessionForResume } from "@/engine/session/reader.ts";
import { lineToRecords, recordsFromParsedLine } from "@/engine/session/record/reader.ts";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { Session, SessionChain } from "@/engine/session/record/state.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { classifyProviderError } from "@/engine/transport/errors.ts";
import { streamWithRetry } from "@/engine/transport/retry.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";

const diagnostic = "API Error: 500 fixture unavailable";
const envelope = {
  type: "assistant",
  uuid: "diagnostic-id",
  timestamp: "2026-01-01T00:00:00Z",
  isApiErrorMessage: true,
  error: "server_error",
  truncatedAfterOutput: true,
  message: {
    role: "assistant",
    model: "<synthetic>",
    content: [{ type: "text", text: diagnostic }],
  },
};

describe("display-only request diagnostics", () => {
  it("persists the incomplete-answer marker without adding the warning to resumed model history", async () => {
    const root = mkdtempSync(join(tmpdir(), "incomplete-answer-"));
    const saved = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = root;
    try {
      const session = new Session("incomplete-answer", root);
      await appendRecord(session, {
        type: "user_message",
        ts: new Date().toISOString(),
        content: "fixture prompt",
      });
      const report = createTurnErrorSink({
        session,
        provider: "anthropic",
        model: "fixture-model",
        isCurrent: () => true,
        settleReply: async () => {
          await appendRecord(session, {
            type: "assistant_message",
            ts: new Date().toISOString(),
            content: "Retained partial.",
          });
        },
        setTranscript: () => {},
        emitPushEvent: () => {},
      });
      const raw = (async function* () {
        yield new TextEncoder().encode(
          [
            'event: content_block_start\ndata: {"index":0,"content_block":{"type":"text","text":""}}\n\n',
            'event: content_block_delta\ndata: {"index":0,"delta":{"type":"text_delta","text":"Retained partial."}}\n\n',
            'event: content_block_stop\ndata: {"index":0}\n\n',
            'event: error\ndata: {"error":{"type":"overloaded_error","message":"fixture overload"}}\n\n',
          ].join(""),
        );
      })();
      for await (const event of translateResponseAnthropic(raw)) {
        if (event.kind === "error")
          await report({ message: event.error, ...(event.meta ? { meta: event.meta } : {}) });
      }
      expect(session.records.at(-1)).toMatchObject({
        type: "api_error",
        truncatedAfterOutput: true,
      });
      const loaded = await loadSessionForResume(session.id, root);
      expect(loaded.records.at(-1)).toMatchObject({
        type: "api_error",
        truncatedAfterOutput: true,
      });
      const wire = JSON.stringify(sessionRecordsToMessages(loaded.records));
      expect(wire).toContain("Retained partial.");
      expect(wire).not.toContain("may be incomplete");
      expect(wire).toContain("fixture prompt");
    } finally {
      if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = saved;
      removeScratch(root);
    }
  });
  it("formats the Anthropic body limit without fractional megabytes", async () => {
    const root = mkdtempSync(join(tmpdir(), "body-limit-text-"));
    const saved = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = root;
    try {
      const session = new Session("body-limit-text", root);
      const err = new ProviderHttpError({
        provider: "anthropic",
        status: 413,
        body: JSON.stringify({
          error: { type: "request_too_large", message: "fixture too large" },
        }),
      });
      const ctx = {
        provider: "anthropic",
        model: "fixture-model",
        sessionId: session.id,
      } as RequestContext;
      let meta: import("@/engine/transport/error-meta.ts").ErrorMeta | undefined;
      for await (const event of streamWithRetry(
        ctx,
        {
          startStreamAttempt: () => {
            throw err;
          },
          recoverableError: (error) => classifyProviderError(error, { provider: "anthropic" }),
        },
        {},
      )) {
        if (event.kind === "error") meta = event.meta;
      }
      if (!meta) throw new Error("Missing body-size error metadata");
      await createTurnErrorSink({
        session,
        provider: "anthropic",
        model: "fixture-model",
        isCurrent: () => true,
        settleReply: async () => {},
        setTranscript: () => {},
        emitPushEvent: () => {},
      })({ message: err.message, meta });
      expect(session.records.at(-1)).toMatchObject({
        content:
          "Request too large (max 32MB). Accumulated images and attachments in the conversation pushed the request over the limit. Run /compact, or double press esc to go back and remove attachments.",
      });
    } finally {
      if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = saved;
      removeScratch(root);
    }
  });
  it("draws a Claude error relayed by Antigravity as its message, never as the raw body", async () => {
    const root = mkdtempSync(join(tmpdir(), "relayed-error-text-"));
    const saved = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = root;
    try {
      const session = new Session("relayed-error-text", root);
      const relayed = JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message: "messages.3: fixture rejection" },
        request_id: "req_fixture",
      });
      const err = new ProviderHttpError({
        provider: "antigravity",
        status: 400,
        body: JSON.stringify({
          error: { code: 400, status: "INVALID_ARGUMENT", message: relayed },
        }),
      });
      const ctx = {
        provider: "antigravity",
        model: "claude-opus-5-5",
        sessionId: session.id,
      } as RequestContext;
      let meta: import("@/engine/transport/error-meta.ts").ErrorMeta | undefined;
      for await (const event of streamWithRetry(
        ctx,
        {
          startStreamAttempt: () => {
            throw err;
          },
          recoverableError: providers.get("antigravity").recoverableError,
        },
        {},
      )) {
        if (event.kind === "error") meta = event.meta;
      }
      if (!meta) throw new Error("Missing relayed error metadata");
      const rows: string[] = [];
      await createTurnErrorSink({
        session,
        provider: "antigravity",
        model: "claude-opus-5-5",
        isCurrent: () => true,
        settleReply: async () => {},
        setTranscript: (update) => {
          if (typeof update === "function") {
            for (const entry of update([])) if (entry.kind === "api_error") rows.push(entry.text);
          }
        },
        emitPushEvent: () => {},
      })({ message: err.message, meta });
      expect(rows).toEqual(["messages.3: fixture rejection"]);
      expect(session.records.at(-1)).toMatchObject({
        type: "api_error",
        content: "messages.3: fixture rejection",
      });
    } finally {
      if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = saved;
      removeScratch(root);
    }
  });

  for (const sidecar of [undefined, { provider: "anthropic", model: "fixture-model" }]) {
    it(`reads ${sidecar ? "local" : "foreign"} error envelopes without promoting them to model output`, () => {
      const records = recordsFromParsedLine({ ...envelope, ...(sidecar ? { _os: sidecar } : {}) });
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        type: "api_error",
        content: diagnostic,
        error: "server_error",
        truncatedAfterOutput: true,
      });
      expect(sessionRecordsToMessages(records)).toEqual([]);
      expect(sessionRecordsToTranscript(records)).toMatchObject([
        { kind: "api_error", text: diagnostic },
      ]);
      const serialized = JSON.parse(
        serializeRecord(records[0]!, new SessionChain(), { sessionId: "fixture", cwd: "/fixture" }),
      );
      expect(serialized).toMatchObject({
        isApiErrorMessage: true,
        error: "server_error",
        message: { model: "<synthetic>" },
      });
      expect(lineToRecords(JSON.stringify(serialized))[0]).toMatchObject({
        type: "api_error",
        content: diagnostic,
      });
    });
  }

  it("keeps real output with identical text and preserves adjacent message groups", () => {
    const errorRecords = recordsFromParsedLine(envelope);
    const realRecords = recordsFromParsedLine({
      ...envelope,
      message: { ...envelope.message, model: "fixture-model" },
    });
    const records = [
      ...recordsFromParsedLine({ type: "user", message: { content: "failed prompt" } }),
      ...errorRecords,
      ...recordsFromParsedLine({ type: "user", message: { content: "next prompt" } }),
      ...realRecords,
    ];
    const messages = sessionRecordsToMessages(records);
    expect(messages.filter((message) => message.role === "assistant")).toHaveLength(1);
    expect(JSON.stringify(messages)).toContain("failed prompt");
    expect(JSON.stringify(messages)).toContain("next prompt");
    expect(JSON.stringify(messages).split(diagnostic)).toHaveLength(2);
  });

  for (const large of [false, true]) {
    it(`resumes ${large ? "large" : "small"} diagnostics for display only across request lowerings`, async () => {
      const root = mkdtempSync(join(tmpdir(), "diagnostic-resume-"));
      const saved = process.env.OTHERSIDE_CONFIG_DIR;
      const savedTail = process.env.OTHERSIDE_RESUME_TAIL_ENTRIES;
      process.env.OTHERSIDE_CONFIG_DIR = root;
      process.env.OTHERSIDE_RESUME_TAIL_ENTRIES = "2";
      const session = new Session("diagnostic-resume", root);
      try {
        await appendRecord(session, {
          type: "user_message",
          ts: envelope.timestamp,
          content: "accepted prompt",
        });
        await appendRecord(
          session,
          recordsFromParsedLine({
            ...envelope,
            _os: { provider: "zai", model: "diagnostic-model" },
          })[0]!,
        );
        if (large) {
          await fs.appendFile(
            sessionPathForCwd(root, session.id),
            `${JSON.stringify({ type: "fixture-padding", content: "x".repeat(5_300_000) })}\n`,
          );
        }
        await appendRecord(session, {
          type: "assistant_message",
          ts: envelope.timestamp,
          content: "valid partial reply",
          provider: "anthropic",
          model: "claude-opus-5-5",
        });
        const tailDiagnostic = recordsFromParsedLine(envelope)[0]!;
        if (!("uuid" in tailDiagnostic)) throw new Error("Missing diagnostic identity");
        await appendRecord(session, { ...tailDiagnostic, uuid: "tail-diagnostic" });
        const resumed = await loadSessionForResume(session.id, root);
        if (large) expect(resumed.recordsArePartial).toBe(true);
        expect(
          sessionRecordsToTranscript(resumed.tailRecords ?? resumed.records).filter(
            (row) => row.kind === "api_error",
          ),
        ).toHaveLength(large ? 1 : 2);
        const messages = sessionRecordsToMessages(resumed.modelRecords ?? resumed.records);
        expect(JSON.stringify(messages)).not.toContain(diagnostic);
        expect(JSON.stringify(messages)).toContain("accepted prompt");
        expect(JSON.stringify(messages)).toContain("valid partial reply");
        const restored = resolveSessionBrokerState(resumed.records, {
          provider: "anthropic",
          model: "claude-opus-5-5",
          effort: "high",
        });
        expect(restored.provider).toBe("anthropic");
        expect(restored.model).toBe("claude-opus-5-5");
        const compact = appendCompactDirective(messages, "fixture summary directive");
        for (const provider of providers.list()) {
          const ctx: RequestContext = {
            provider: provider.id,
            model: provider.defaultModelId(),
            sessionId: session.id,
            cwd: root,
            permissionMode: "default",
            effort: "high",
          };
          const body = provider.translateRequest(ctx, compact, []);
          expect(JSON.stringify(body)).not.toContain(diagnostic);
          expect(JSON.stringify(body)).toContain("valid partial reply");
          const forkBody = provider.translateRequest({ ...ctx, isForkChild: true }, messages, []);
          expect(JSON.stringify(forkBody)).not.toContain(diagnostic);
        }
      } finally {
        if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
        else process.env.OTHERSIDE_CONFIG_DIR = saved;
        if (savedTail === undefined) delete process.env.OTHERSIDE_RESUME_TAIL_ENTRIES;
        else process.env.OTHERSIDE_RESUME_TAIL_ENTRIES = savedTail;
        removeScratch(root);
      }
    });
  }

  it("keeps a failed diagnostic write live without changing context or the durable head", async () => {
    const root = mkdtempSync(join(tmpdir(), "diagnostic-write-"));
    const saved = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = root;
    const session = new Session("diagnostic-write", root);
    try {
      await appendRecord(session, {
        type: "user_message",
        ts: envelope.timestamp,
        content: "accepted prompt",
      });
      session.messages.push(...sessionRecordsToMessages(session.records));
      const head = session.chain.headUuid;
      const write = spyOn(fs, "appendFile").mockImplementationOnce(async () => {
        throw Object.assign(new Error("fixture disk full"), { code: "ENOSPC" });
      });
      try {
        await appendRecord(session, recordsFromParsedLine(envelope)[0]!);
      } finally {
        write.mockRestore();
      }
      expect(session.transcriptWriterHealth.getState()?.code).toBe("ENOSPC");
      expect(session.records.at(-1)?.type).toBe("api_error");
      expect(session.chain.headUuid).toBe(head);
      expect(JSON.stringify(session.messages)).not.toContain(diagnostic);
      await appendRecord(session, {
        type: "user_message",
        ts: envelope.timestamp,
        content: "next prompt",
      });
      expect(session.transcriptWriterHealth.getState()).toBeNull();
      const resumed = await loadSessionForResume(session.id, root);
      expect(JSON.stringify(sessionRecordsToMessages(resumed.records))).not.toContain(diagnostic);
      expect(JSON.stringify(resumed.records)).toContain("accepted prompt");
    } finally {
      if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = saved;
      removeScratch(root);
    }
  });
});

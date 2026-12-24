import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EMPTY_SYNC_CURSOR } from "@/backend/app/session/sync/cursor.ts";
import { syncOutgoingEvents } from "@/backend/app/session/sync/rails/durable.ts";
import type { Device } from "@/backend/shared/device.ts";
import { _resetWireLatchesForTests } from "@/engine/providers/anthropic/testing.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { scanSessionHead } from "@/engine/session/listing.ts";
import {
  CONVERSATION_OPENING_ATTACHMENT_TYPE,
  conversationOpeningRecord,
  restoreSessionOpening,
} from "@/engine/session/opening/index.ts";
import {
  lineToRecords,
  Session,
  SessionChain,
  type SessionRecord,
  serializeRecord,
} from "@/engine/session/record/index.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import {
  mainTokenTotalsFromRecords,
  usageByProviderFromRecords,
} from "@/engine/session/usage/store.ts";
import * as skillRegistry from "@/engine/skills/registry.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import {
  assembleProviderTurn,
  buildSessionOpening,
  clearSessionOpening,
  getSessionOpening,
} from "@/engine/translator/index.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import { _setEnvInfoOverrideForTesting } from "@/harness/core/env-info.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { restoreEnvVar } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { autoMemEntrypoint } from "@/kernel/storage/memory/entrypoint.ts";
import { canonicalize } from "@/kernel/storage/memory/walker.ts";
import { closeProtocolPeers, ProtocolPeer } from "@/modes/acp/__tests__/protocol-peer.ts";
import { HistoryProjection } from "@/modes/acp/session/history.ts";
import {
  type EnrichedSessionEntry,
  previewLinesFromRecords,
  searchTextFor,
} from "@/ui/panels/resume/entries.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";

const ENV_KEYS = [
  "HOME",
  "OTHERSIDE_CONFIG_DIR",
  "OTHERSIDE_POLICY_DIR",
  "OTHERSIDE_SCRATCHPAD_DIR",
  "OTHERSIDE_USE_BEDROCK",
  "OTHERSIDE_DISABLE_AUTO_MEMORY",
] as const;

let rootDir = "";
let projectDir = "";
let savedEnv: Map<string, string | undefined>;
let priorCwd = "";
let priorSkills: skillRegistry.SkillRegistrySnapshot;
const trackedSessions = new Set<string>();

beforeAll(() => {
  registerAllProviders();
  registerAllBuiltins();
});

beforeEach(() => {
  priorSkills = skillRegistry.snapshot();
  skillRegistry.clear();
  priorCwd = process.cwd();
  savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

  rootDir = canonicalize(mkdtempSync(join(tmpdir(), "otherside-opening-record-")));
  projectDir = join(rootDir, "project");
  const homeDir = join(rootDir, "home");
  const configDir = join(rootDir, "config");
  const policyDir = join(rootDir, "policy");
  const scratchpadDir = join(rootDir, "scratchpad");
  for (const dir of [projectDir, homeDir, configDir, policyDir, scratchpadDir]) {
    mkdirSync(dir, { recursive: true });
  }

  process.env.HOME = homeDir;
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  process.env.OTHERSIDE_POLICY_DIR = policyDir;
  process.env.OTHERSIDE_SCRATCHPAD_DIR = scratchpadDir;
  delete process.env.OTHERSIDE_USE_BEDROCK;
  delete process.env.OTHERSIDE_DISABLE_AUTO_MEMORY;

  writeFileSync(
    join(configDir, "credentials.json"),
    JSON.stringify({
      anthropic: {
        accessToken: "fixture-access-token",
        refreshToken: "fixture-refresh-token",
        expiresAt: 1_800_000_000_000,
        accountUuid: "acct-fixture",
      },
    }),
  );

  _setEnvInfoOverrideForTesting({
    workspaceDir: projectDir,
    isGitRepo: true,
    platform: "darwin",
    osVersion: "Darwin 0.0.0",
    shell: "zsh",
  });
  process.chdir(projectDir);
});

afterEach(async () => {
  await closeProtocolPeers();
  for (const sessionId of trackedSessions) clearSessionOpening(sessionId);
  trackedSessions.clear();
  _resetWireLatchesForTests();
  skillRegistry.replaceSnapshot(priorSkills);
  _setEnvInfoOverrideForTesting(null);
  process.chdir(priorCwd);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (rootDir !== "") removeScratch(rootDir);
});

function initGitRepo(cwd: string): void {
  const run = (args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", cwd, ...args], {
      stdout: "ignore",
      stderr: "ignore",
    });
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`);
  };
  run(["init", "-b", "main"]);
  run(["config", "user.name", "Fixture Author"]);
  run(["config", "user.email", "fixture@example.invalid"]);
  writeFileSync(join(cwd, "README.md"), "initial\n");
  run(["add", "README.md"]);
  run(["commit", "-m", "initial commit"]);
}

async function runPeerPrompt(peer: ProtocolPeer, sessionId: string, text: string): Promise<void> {
  const start = peer.frames.length;
  const response = await peer.prompt(sessionId, text);
  expect(response.error).toBeUndefined();
  await peer.wait(
    (frame) =>
      peer.frames.indexOf(frame) >= start &&
      frame.method === "session/update" &&
      isRecord(frame.params) &&
      frame.params.sessionId === sessionId &&
      isRecord(frame.params.update) &&
      frame.params.update.sessionUpdate === "state_update" &&
      frame.params.update.state === "idle",
  );
}

function makeContext(sessionId: string): RequestContext {
  trackedSessions.add(sessionId);
  return {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "high",
    permissionMode: "default",
    sessionId,
    cwd: projectDir,
    agentic: true,
  };
}

function buildWholeBody(
  ctx: RequestContext,
  messages: Message[],
  seed: { currentDate?: string; gitStatus?: string } = {},
): unknown {
  _resetWireLatchesForTests();
  const provider = providers.get(ctx.provider);
  const turn = assembleProviderTurn({
    ctx,
    provider,
    messages,
    injections: makeQueue(),
    config: { ...DEFAULT_CONFIG, multiProvider: false },
    ...seed,
  });
  return provider.translateRequest(ctx, turn.messages, turn.tools);
}

function roundTripRecords(records: readonly SessionRecord[], sessionId: string): SessionRecord[] {
  const chain = new SessionChain();
  const stamp = { sessionId, cwd: projectDir };
  return records
    .map((record) => serializeRecord(record, chain, stamp))
    .flatMap((line) => lineToRecords(line));
}

describe("recorded conversation opening", () => {
  it("records the opening once and rebuilds the exact whole request body in a resumed child process", async () => {
    const peerEnv = {
      OTHERSIDE_POLICY_DIR: join(rootDir, "policy"),
      OTHERSIDE_DISABLE_AUTO_MEMORY: undefined,
    };
    const peer = new ProtocolPeer({}, peerEnv, undefined, projectDir);
    initGitRepo(peer.cwd);
    const canonicalPeerCwd = canonicalize(peer.cwd);
    writeFileSync(join(peer.cwd, "OTHERSIDE.md"), "Follow original workspace contract.");
    const peerConfigDir = join(peer.root, "config");
    const prevConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = peerConfigDir;
    const memoryIndexes = new Set([
      autoMemEntrypoint(peer.cwd),
      autoMemEntrypoint(canonicalPeerCwd),
    ]);
    restoreEnvVar("OTHERSIDE_CONFIG_DIR", prevConfigDir);
    for (const memoryIndex of memoryIndexes) {
      mkdirSync(dirname(memoryIndex), { recursive: true });
      writeFileSync(memoryIndex, "Memory index v1.");
    }

    await peer.initialize(2);
    const sessionId = await peer.session();
    await runPeerPrompt(peer, sessionId, "first prompt");
    await peer.wait(() => peer.providerRequests.some((req) => isRecord(req.body)));

    const firstRecords = peer.records(sessionId);
    const openingRecords = firstRecords.filter(
      (rec) =>
        rec.type === "attachment" &&
        isRecord(rec.attachment) &&
        rec.attachment.type === CONVERSATION_OPENING_ATTACHMENT_TYPE,
    );
    expect(openingRecords).toHaveLength(1);
    const openingAttachment =
      openingRecords[0]?.type === "attachment"
        ? (openingRecords[0].attachment as unknown as Record<string, unknown>)
        : {};
    expect(Object.keys(openingAttachment).sort()).toEqual([
      "currentDate",
      "cwd",
      "files",
      "gitStatus",
      "modelListings",
      "scratchpad",
      "type",
    ]);
    const recordedFiles = openingAttachment.files as Record<string, unknown>[];
    expect(recordedFiles.length).toBeGreaterThanOrEqual(2);
    for (const entry of recordedFiles) {
      expect(Object.keys(entry).sort()).toEqual(["content", "path", "scope"]);
    }

    const transcriptRelPath = readdirSync(peer.root, { recursive: true, encoding: "utf8" }).find(
      (candidate) => candidate.endsWith(`${sessionId}.jsonl`),
    );
    if (!transcriptRelPath) throw new Error("Missing transcript file");
    const transcriptFullPath = join(peer.root, transcriptRelPath);
    const checkpoint = readFileSync(transcriptFullPath, "utf8");

    for (const memoryIndex of memoryIndexes) {
      writeFileSync(memoryIndex, "Memory index v2 after checkpoint.");
    }
    writeFileSync(join(peer.cwd, "README.md"), "dirty working tree after checkpoint\n");

    await runPeerPrompt(peer, sessionId, "second prompt");
    await peer.wait(() => peer.providerRequests.filter((req) => isRecord(req.body)).length === 2);
    const liveSecond = peer.providerRequests.filter((req) => isRecord(req.body)).at(-1);
    expect(
      peer
        .records(sessionId)
        .filter(
          (rec) =>
            rec.type === "attachment" &&
            isRecord(rec.attachment) &&
            rec.attachment.type === CONVERSATION_OPENING_ATTACHMENT_TYPE,
        ),
    ).toHaveLength(1);
    await peer.close(true);

    writeFileSync(transcriptFullPath, checkpoint);
    const resumedPeer = new ProtocolPeer({}, peerEnv, peer.root, projectDir);
    await resumedPeer.initialize(2);
    await resumedPeer.result("session/load", {
      sessionId,
      cwd: resumedPeer.cwd,
      mcpServers: [],
    });
    await runPeerPrompt(resumedPeer, sessionId, "second prompt");
    await resumedPeer.wait(() => resumedPeer.providerRequests.some((req) => isRecord(req.body)));
    const resumedSecond = resumedPeer.providerRequests.find((req) => isRecord(req.body));

    expect(resumedSecond?.harness).toEqual(liveSecond?.harness);
    expect(resumedSecond?.body).toEqual(liveSecond?.body);
    expect(resumedSecond?.tools).toEqual(liveSecond?.tools);
    expect(
      resumedPeer
        .records(sessionId)
        .filter(
          (rec) =>
            rec.type === "attachment" &&
            isRecord(rec.attachment) &&
            rec.attachment.type === CONVERSATION_OPENING_ATTACHMENT_TYPE,
        ),
    ).toHaveLength(1);
    await resumedPeer.close();
  }, 15_000);

  it("restores the last opening after the last compaction and falls back cleanly for older transcripts", () => {
    const sessionId = `restore-${crypto.randomUUID()}`;
    const ctx = makeContext(sessionId);
    const instructionsPath = join(projectDir, "OTHERSIDE.md");

    writeFileSync(instructionsPath, "Opening before compaction.");
    const beforeCompact = buildSessionOpening({
      cwd: projectDir,
      currentDate: "2026-03-01",
      gitStatus: "Branch: old",
    });

    writeFileSync(instructionsPath, "Opening after compaction.");
    const afterCompact = buildSessionOpening({
      cwd: projectDir,
      currentDate: "2026-03-05",
      gitStatus: "Branch: post-compact",
    });

    const history: Message[] = [{ role: "user", content: [{ type: "text", text: "Continue." }] }];
    const expectedBody = buildWholeBody(ctx, history, {
      currentDate: "2026-03-05",
      gitStatus: "Branch: post-compact",
    });
    clearSessionOpening(sessionId);

    writeFileSync(instructionsPath, "Disk edited while closed.");

    const recordsWithPostCompactOpening = roundTripRecords(
      [
        conversationOpeningRecord(beforeCompact),
        {
          type: "compaction_mark",
          ts: "2026-03-04T00:00:00.000Z",
          summary_ref: "Compacted conversation summary.",
        },
        conversationOpeningRecord(afterCompact),
      ],
      sessionId,
    );
    restoreSessionOpening(sessionId, recordsWithPostCompactOpening);
    expect(buildWholeBody(ctx, history)).toEqual(expectedBody);

    const recordsEndingAtCompaction = roundTripRecords(
      [
        conversationOpeningRecord(beforeCompact),
        {
          type: "compaction_mark",
          ts: "2026-03-04T00:00:00.000Z",
          summary_ref: "Compacted conversation summary.",
        },
      ],
      sessionId,
    );
    restoreSessionOpening(sessionId, recordsEndingAtCompaction);
    expect(getSessionOpening(sessionId)).toBeUndefined();

    const legacyRecords = roundTripRecords(
      [{ type: "user_message", ts: "2026-03-01T00:00:00.000Z", content: "Legacy hello" }],
      sessionId,
    );
    restoreSessionOpening(sessionId, legacyRecords);
    expect(getSessionOpening(sessionId)).toBeUndefined();
    const freshFromLegacy = buildWholeBody(ctx, history, {
      currentDate: "2026-03-09",
      gitStatus: "Branch: legacy-fresh",
    });
    expect(JSON.stringify(freshFromLegacy)).toContain("Disk edited while closed.");
    expect(JSON.stringify(freshFromLegacy)).toContain("Branch: legacy-fresh");
  });

  it("never exposes the recorded opening as a message, transcript row, ACP update, search hit, sync event, or usage count", async () => {
    const sessionId = `invisible-${crypto.randomUUID()}`;
    trackedSessions.add(sessionId);
    const instructionsPath = join(projectDir, "OTHERSIDE.md");
    const secretMarker = "OPENING_INTERNAL_SENTINEL_9941";
    writeFileSync(instructionsPath, `${secretMarker} {"usage":{"input_tokens":999}}`);

    const opening = buildSessionOpening({
      cwd: projectDir,
      currentDate: "2026-06-01",
      gitStatus: "Branch: sentinel-branch",
    });
    const rawRecords: SessionRecord[] = [
      { type: "user_message", ts: "2026-06-01T00:00:00.000Z", content: "Visible user question" },
      conversationOpeningRecord(opening),
      {
        type: "assistant_message",
        ts: "2026-06-01T00:00:01.000Z",
        content: "Visible assistant reply",
        provider: "anthropic",
        model: "claude-opus-5-5",
      },
    ];
    const chain = new SessionChain();
    const stamp = { sessionId, cwd: projectDir };
    const lines = rawRecords.map((record) => serializeRecord(record, chain, stamp));
    const records = lines.flatMap((line) => lineToRecords(line));

    const messages = sessionRecordsToMessages(records);
    expect(messages).toHaveLength(2);
    expect(JSON.stringify(messages)).not.toContain(secretMarker);

    const transcriptRows = sessionRecordsToTranscript(records);
    expect(transcriptRows.map((row) => row.kind)).toEqual(["user", "assistant"]);
    expect(JSON.stringify(transcriptRows)).not.toContain(secretMarker);

    const history = new HistoryProjection({
      sessionId,
      version: 2,
      cwd: projectDir,
      images: "omit",
      sidechain: false,
      fromStart: true,
      subagents: new Map(),
    });
    const acpItems = lines.flatMap((line, index) => history.line(line, index));
    expect(JSON.stringify(acpItems)).not.toContain(secretMarker);
    expect(acpItems).toHaveLength(2);

    const previewLines = previewLinesFromRecords(records);
    expect(previewLines.map((line) => line.text)).toEqual([
      "Visible user question",
      "Visible assistant reply",
    ]);
    const headScan = scanSessionHead(lines.join("\n"));
    expect(headScan.preview).toBe("Visible user question");
    const fakeEntry: EnrichedSessionEntry = {
      phase: "enriched",
      id: sessionId,
      path: join(projectDir, `${sessionId}.jsonl`),
      updatedAt: Date.now(),
      sizeBytes: lines.join("\n").length,
      slugMatched: true,
      title: null,
      preview: headScan.preview ?? "",
      cwd: headScan.cwd,
      branch: headScan.branch,
      holder: null,
      archived: false,
      importedFrom: null,
    };
    expect(searchTextFor(fakeEntry)).not.toContain(secretMarker);

    expect(usageByProviderFromRecords(records)).toEqual({});
    expect(mainTokenTotalsFromRecords(records)).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    });

    const syncSession = new Session(sessionId, projectDir);
    for (const record of [conversationOpeningRecord(opening)]) {
      syncSession.pushRecord(record);
    }
    const syncOutcome = await syncOutgoingEvents({
      device: { id: "dev-fixture", name: "Fixture" } as Device,
      session: syncSession,
      userId: "user-fixture",
      accessToken: "token-fixture",
      sessionKey: new Uint8Array(32),
      ratchet: new Map(),
      fromIndex: 0,
      cursor: EMPTY_SYNC_CURSOR,
    });
    expect(syncOutcome.idx).toBe(1);
    expect(syncOutcome.cursor).toEqual(EMPTY_SYNC_CURSOR);
  });
});

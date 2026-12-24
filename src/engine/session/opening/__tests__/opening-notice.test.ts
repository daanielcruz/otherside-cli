import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { _resetWireLatchesForTests } from "@/engine/providers/anthropic/_infra/wire-latches.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import {
  scriptedProvider,
  turnEvents,
  turnHost,
} from "@/engine/queue/runtime/__tests__/turn-fixture.ts";
import {
  announceAvailability,
  availabilityNoticeRecord,
  sessionAvailability,
} from "@/engine/session/availability/index.ts";
import {
  announceOpeningChanges,
  conversationOpeningRecord,
  OPENING_NOTICE_ATTACHMENT_TYPE,
  openingNoticeRecord,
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
import * as skillRegistry from "@/engine/skills/registry.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import {
  assembleProviderTurn,
  buildSessionOpening,
  captureOpeningFiles,
  clearSessionOpening,
  setSessionOpening,
} from "@/engine/translator/index.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import { _setEnvInfoOverrideForTesting } from "@/harness/core/env-info.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { autoMemEntrypoint } from "@/kernel/storage/memory/entrypoint.ts";
import { canonicalize } from "@/kernel/storage/memory/walker.ts";
import { closeProtocolPeers, ProtocolPeer } from "@/modes/acp/__tests__/protocol-peer.ts";

const ENV_KEYS = [
  "HOME",
  "OTHERSIDE_CONFIG_DIR",
  "OTHERSIDE_POLICY_DIR",
  "OTHERSIDE_SCRATCHPAD_DIR",
  "OTHERSIDE_USE_BEDROCK",
  "OTHERSIDE_DISABLE_AUTO_MEMORY",
] as const;

interface WireBody {
  system: unknown[];
  tools: unknown[];
  messages: { role: string; content: unknown }[];
}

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

  rootDir = canonicalize(mkdtempSync(join(tmpdir(), "otherside-opening-notice-")));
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
  providers.removeOverride("xai");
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

function withoutBreakpoints(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutBreakpoints);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "cache_control" && key !== "labels")
      .map(([key, entry]) => [
        key,
        key === "content" && typeof entry === "string"
          ? [{ text: entry, type: "text" }]
          : withoutBreakpoints(entry),
      ]),
  );
}

function makeContext(sessionId: string, cwd = projectDir): RequestContext {
  trackedSessions.add(sessionId);
  return {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "high",
    permissionMode: "default",
    sessionId,
    cwd,
    agentic: true,
  };
}

function buildBody(ctx: RequestContext, messages: Message[]): WireBody {
  _resetWireLatchesForTests();
  const provider = providers.get(ctx.provider);
  const turn = assembleProviderTurn({
    ctx,
    provider,
    messages,
    injections: makeQueue(),
    config: { ...DEFAULT_CONFIG, multiProvider: false },
  });
  return provider.translateRequest(ctx, turn.messages, turn.tools) as WireBody;
}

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

describe("opening change notices at the end of the conversation", () => {
  it("announces date and added, edited, or removed instruction files once at the end, skips memory index, and replays identically", () => {
    const sessionId = `notice-${crypto.randomUUID()}`;
    const ctx = makeContext(sessionId);
    const mainInstructions = join(projectDir, "OTHERSIDE.md");
    const localInstructions = join(projectDir, "OTHERSIDE.local.md");
    const addedRule = join(projectDir, ".otherside", "rules", "checks.md");
    const memoryIndex = autoMemEntrypoint(projectDir);
    mkdirSync(dirname(memoryIndex), { recursive: true });

    writeFileSync(mainInstructions, "Rule alpha.");
    writeFileSync(localInstructions, "Private note.");
    writeFileSync(memoryIndex, "Memory index v1.");

    const opening = buildSessionOpening({
      cwd: projectDir,
      currentDate: "2026-06-01",
      gitStatus: "Current branch: main\n\nStatus:\n(clean)",
    });
    setSessionOpening(sessionId, opening);

    const provider = providers.get("anthropic");
    const declaredNames = assembleProviderTurn({
      ctx,
      provider,
      messages: [],
      injections: makeQueue(),
      config: { ...DEFAULT_CONFIG, multiProvider: false },
    }).tools.map((tool) => tool.name);

    const messages: Message[] = [
      { role: "user", id: "sub-1", content: [{ type: "text", text: "Start work." }] },
    ];
    const records: SessionRecord[] = [
      {
        type: "user_message",
        ts: "2026-06-01T00:00:00.000Z",
        submissionId: "sub-1",
        content: "Start work.",
      },
    ];
    const firstAvailability = announceAvailability(
      messages,
      sessionAvailability(ctx, declaredNames),
    );
    if (firstAvailability !== null) records.push(availabilityNoticeRecord(firstAvailability));
    records.push(conversationOpeningRecord(opening));

    const firstBody = buildBody(ctx, messages);

    messages.push({
      role: "assistant",
      content: [{ type: "text", text: "Working on it." }],
      producedBy: "anthropic",
      producedModel: "claude-opus-5-5",
    });
    records.push({
      type: "assistant_message",
      ts: "2026-06-01T00:00:01.000Z",
      content: "Working on it.",
      provider: "anthropic",
      model: "claude-opus-5-5",
    });

    writeFileSync(mainInstructions, "Rule beta.");
    mkdirSync(dirname(addedRule), { recursive: true });
    writeFileSync(addedRule, "Always run checks.");
    unlinkSync(localInstructions);
    writeFileSync(memoryIndex, "Memory index v2 ignored.");

    messages.push({
      role: "user",
      id: "sub-2",
      content: [{ type: "text", text: "Next step." }],
    });
    records.push({
      type: "user_message",
      ts: "2026-06-02T00:00:00.000Z",
      submissionId: "sub-2",
      content: "Next step.",
    });
    const changeNotice = announceOpeningChanges(messages, opening, {
      currentDate: "2026-06-02",
      files: captureOpeningFiles(projectDir),
    });
    expect(changeNotice).not.toBeNull();
    if (changeNotice !== null) records.push(openingNoticeRecord(changeNotice));

    const secondBody = buildBody(ctx, messages);

    expect(withoutBreakpoints(secondBody.system)).toEqual(withoutBreakpoints(firstBody.system));
    expect(secondBody.tools).toEqual(firstBody.tools);
    expect(withoutBreakpoints(secondBody.messages.slice(0, firstBody.messages.length))).toEqual(
      withoutBreakpoints(firstBody.messages),
    );

    const trailingMessage = secondBody.messages.at(-1);
    expect(trailingMessage?.role).toBe("system");
    const trailingText = JSON.stringify(trailingMessage?.content);
    const expectedNoticeText = [
      "Today's date is now 2026-06-02.",
      "These instruction files changed since this conversation began. Each text below replaces the earlier copy of the same file.",
      `Contents of ${mainInstructions} (project instructions, checked into the codebase):\n\nRule beta.`,
      `Contents of ${addedRule} (project instructions, checked into the codebase):\n\nAlways run checks.`,
      `${localInstructions} was removed; its instructions no longer apply.`,
    ].join("\n\n");
    expect(trailingMessage?.content).toMatchObject([{ type: "text", text: expectedNoticeText }]);
    expect(trailingText).not.toContain("Memory index");
    expect(trailingText).not.toContain("gitStatus");

    messages.push({
      role: "assistant",
      content: [{ type: "text", text: "Noted." }],
      producedBy: "anthropic",
      producedModel: "claude-opus-5-5",
    });
    records.push({
      type: "assistant_message",
      ts: "2026-06-02T00:00:01.000Z",
      content: "Noted.",
      provider: "anthropic",
      model: "claude-opus-5-5",
    });

    writeFileSync(memoryIndex, "Memory index v3 still ignored.");
    messages.push({
      role: "user",
      id: "sub-3",
      content: [{ type: "text", text: "Final step." }],
    });
    records.push({
      type: "user_message",
      ts: "2026-06-02T00:00:02.000Z",
      submissionId: "sub-3",
      content: "Final step.",
    });
    const noFurtherChange = announceOpeningChanges(messages, opening, {
      currentDate: "2026-06-02",
      files: captureOpeningFiles(projectDir),
    });
    expect(noFurtherChange).toBeNull();

    const thirdBody = buildBody(ctx, messages);

    const chain = new SessionChain();
    const stamp = { sessionId, cwd: projectDir };
    const persisted = records
      .map((record) => serializeRecord(record, chain, stamp))
      .flatMap((line) => lineToRecords(line));

    clearSessionOpening(sessionId);
    restoreSessionOpening(sessionId, persisted);
    const resumedMessages = sessionRecordsToMessages(persisted);
    expect(
      announceOpeningChanges(resumedMessages, opening, {
        currentDate: "2026-06-02",
        files: captureOpeningFiles(projectDir),
      }),
    ).toBeNull();
    const resumedThirdBody = buildBody(ctx, resumedMessages);

    expect(resumedThirdBody).toEqual(thirdBody);
  });

  it("replays recorded opening-change notices identically across a real child process restart", async () => {
    const peerEnv = {
      OTHERSIDE_POLICY_DIR: join(rootDir, "policy"),
      OTHERSIDE_DISABLE_AUTO_MEMORY: undefined,
    };
    const peer = new ProtocolPeer({}, peerEnv, undefined, projectDir);
    initGitRepo(peer.cwd);
    const mainFile = join(peer.cwd, "OTHERSIDE.md");
    const localFile = join(peer.cwd, "OTHERSIDE.local.md");
    const extraRule = join(peer.cwd, ".otherside", "rules", "extra.md");
    writeFileSync(mainFile, "Initial rule text.");
    writeFileSync(localFile, "Temporary local rule.");

    await peer.initialize(2);
    const sessionId = await peer.session();
    await runPeerPrompt(peer, sessionId, "turn one");
    await peer.wait(() => peer.providerRequests.some((req) => isRecord(req.body)));
    const firstHarnessStr = JSON.stringify(peer.providerRequests[0]?.harness);
    expect(firstHarnessStr).toContain("Initial rule text.");
    expect(firstHarnessStr).toContain("Temporary local rule.");

    writeFileSync(mainFile, "Updated rule text.");
    mkdirSync(dirname(extraRule), { recursive: true });
    writeFileSync(extraRule, "Added rule text.");
    unlinkSync(localFile);

    await runPeerPrompt(peer, sessionId, "turn two");
    await peer.wait(() => peer.providerRequests.filter((req) => isRecord(req.body)).length === 2);

    const noticeRecordsAfterTwo = peer
      .records(sessionId)
      .filter(
        (rec) =>
          rec.type === "attachment" &&
          isRecord(rec.attachment) &&
          rec.attachment.type === OPENING_NOTICE_ATTACHMENT_TYPE,
      );
    expect(noticeRecordsAfterTwo).toHaveLength(1);

    const transcriptRelPath = readdirSync(peer.root, { recursive: true, encoding: "utf8" }).find(
      (candidate) => candidate.endsWith(`${sessionId}.jsonl`),
    );
    if (!transcriptRelPath) throw new Error("Missing transcript file");
    const transcriptFullPath = join(peer.root, transcriptRelPath);
    const checkpoint = readFileSync(transcriptFullPath, "utf8");

    await runPeerPrompt(peer, sessionId, "turn three");
    await peer.wait(() => peer.providerRequests.filter((req) => isRecord(req.body)).length === 3);
    const liveThird = peer.providerRequests.filter((req) => isRecord(req.body)).at(-1);
    await peer.close(true);

    writeFileSync(transcriptFullPath, checkpoint);
    const resumedPeer = new ProtocolPeer({}, peerEnv, peer.root, projectDir);
    await resumedPeer.initialize(2);
    await resumedPeer.result("session/load", {
      sessionId,
      cwd: resumedPeer.cwd,
      mcpServers: [],
    });
    await runPeerPrompt(resumedPeer, sessionId, "turn three");
    await resumedPeer.wait(() => resumedPeer.providerRequests.some((req) => isRecord(req.body)));
    const resumedThird = resumedPeer.providerRequests.find((req) => isRecord(req.body));

    expect(resumedThird?.harness).toEqual(liveThird?.harness);
    expect(resumedThird?.body).toEqual(liveThird?.body);
    expect(resumedThird?.tools).toEqual(liveThird?.tools);
    const thirdHarnessStr = JSON.stringify(resumedThird?.harness);
    const thirdBodyStr = JSON.stringify(resumedThird?.body);
    expect(thirdHarnessStr).toContain("Initial rule text.");
    expect(thirdHarnessStr).toContain("Temporary local rule.");
    expect(thirdHarnessStr).not.toContain("Updated rule text.");
    expect(thirdBodyStr).toContain("Updated rule text.");
    expect(thirdBodyStr).toContain("Added rule text.");
    expect(thirdBodyStr).toContain("was removed; its instructions no longer apply.");
    expect(
      resumedPeer
        .records(sessionId)
        .filter(
          (rec) =>
            rec.type === "attachment" &&
            isRecord(rec.attachment) &&
            rec.attachment.type === OPENING_NOTICE_ATTACHMENT_TYPE,
        ),
    ).toHaveLength(1);
    await resumedPeer.close();
  }, 15_000);

  it("checks for opening changes at the start of a user-opened turn, not on mid-turn tool continuations", async () => {
    const instructionsPath = join(projectDir, "OTHERSIDE.md");
    writeFileSync(instructionsPath, "Before tool edit.");

    const sessionId = `midturn-${crypto.randomUUID()}`;
    trackedSessions.add(sessionId);
    const requests: unknown[] = [];
    const scripted = scriptedProvider([
      [
        {
          kind: "tool_call_complete",
          id: "call-read",
          name: "Read",
          input: { file_path: instructionsPath },
        },
        { kind: "message_stop", stop_reason: "tool_calls" },
      ],
      "Finished turn one.",
      "Finished turn two.",
    ]).provider;
    providers.register({
      ...scripted,
      translateRequest: (ctx, messages, declared) => {
        const body = scripted.translateRequest(ctx, messages, declared);
        requests.push(structuredClone(body));
        if (requests.length === 1) {
          writeFileSync(instructionsPath, "Edited mid-turn before continuation.");
        }
        return body;
      },
    });
    const host = turnHost(sessionId, { cwd: projectDir, permissionMode: "yolo" });
    host.deps.session = new Session(sessionId, projectDir);
    host.deps.config.memoryRecall = false;

    await turnEvents(host, "Read the instructions.");
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1])).not.toContain(
      "These instruction files changed since this conversation began.",
    );
    const noticesAfterFirstTurn = host.deps.session.records.filter(
      (rec) =>
        rec.type === "attachment" &&
        isRecord(rec.attachment) &&
        rec.attachment.type === OPENING_NOTICE_ATTACHMENT_TYPE,
    );
    expect(noticesAfterFirstTurn).toHaveLength(0);

    await turnEvents(host, "Open the next user turn.");
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[2])).toContain(
      "These instruction files changed since this conversation began.",
    );
    expect(JSON.stringify(requests[2])).toContain("Edited mid-turn before continuation.");
    const noticesAfterSecondTurn = host.deps.session.records.filter(
      (rec) =>
        rec.type === "attachment" &&
        isRecord(rec.attachment) &&
        rec.attachment.type === OPENING_NOTICE_ATTACHMENT_TYPE,
    );
    expect(noticesAfterSecondTurn).toHaveLength(1);
  });
});

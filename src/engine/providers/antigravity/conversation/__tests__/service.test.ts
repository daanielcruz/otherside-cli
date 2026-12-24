import { describe, expect, it } from "bun:test";
import { modelCatalogFrom, voiceEnabled, voiceFactsFrom } from "../service.ts";
import {
  AgentTunnel,
  clipText,
  HISTORY_EXCHANGE_LIMIT,
  HISTORY_MIN_BYTES,
  HISTORY_TEXT_LIMIT,
  type HistoryLine,
  seedHistory,
} from "../tunnel.ts";
import { stateUpdateResponse } from "../tunnel-wire.ts";
import type { TunnelReply } from "../wire.ts";

const MODELS = {
  models: {
    "placeholder-fast": {
      displayName: "Placeholder Fast",
      model: "MODEL_PLACEHOLDER_M320",
      supportsImages: true,
      quotaInfo: { remainingFraction: 0.25, resetTime: "2027-01-15T08:00:00Z" },
      tagTitle: "Fast",
      tagDescription: "Limited time",
      supportedMimeTypes: { "audio/wav": true, "image/png": true, "video/mp4": false },
    },
    "placeholder-open": {
      displayName: "Placeholder Open",
      model: "MODEL_OPENAI_GPT_OSS_120B_MEDIUM",
      quotaInfo: { resetTime: "2027-01-15T08:00:00Z" },
    },
    "placeholder-unnumbered": { displayName: "Placeholder Unnumbered", model: "MODEL_NOT_LISTED" },
    "placeholder-internal": { model: "MODEL_PLACEHOLDER_M28" },
  },
  defaultAgentModelId: "placeholder-fast",
  agentModelSorts: [
    {
      displayName: "Recommended",
      groups: [{ modelIds: ["placeholder-open", "placeholder-unnumbered", "placeholder-fast"] }],
    },
  ],
  audioTranscriptionModelIds: ["models/placeholder-transcriber"],
};

describe("what the service says about voice", () => {
  it("offers voice only while the flag it serves is true; absent means off", () => {
    const flag = (value: unknown) => ({
      flags: [{ name: "enable-voice-relay", ...(value as object) }],
    });
    expect(voiceEnabled(flag({ boolValue: true }))).toBe(true);
    expect(voiceEnabled(flag({ boolValue: false }))).toBe(false);
    expect(voiceEnabled(flag({ stringValue: "true" }))).toBe(false);
    expect(voiceEnabled({ flags: [{ name: "enable-voice-remote", boolValue: true }] })).toBe(false);
    expect(voiceEnabled({})).toBe(false);
    expect(voiceEnabled(null)).toBe(false);
  });

  it("lists the account's agent models as the model list orders them, leaving out what it cannot number", () => {
    const catalog = modelCatalogFrom(MODELS);
    expect(catalog.models).toEqual([
      {
        label: "Placeholder Open",
        modelNumber: 342,
        supportsImages: false,
        quota: { remainingFraction: 0, resetSeconds: 1_800_000_000 },
        tagTitle: "",
        tagDescription: "",
        mimeTypes: [],
        modelId: "placeholder-open",
      },
      {
        label: "Placeholder Fast",
        modelNumber: 1320,
        supportsImages: true,
        quota: { remainingFraction: 0.25, resetSeconds: 1_800_000_000 },
        tagTitle: "Fast",
        tagDescription: "Limited time",
        mimeTypes: ["audio/wav", "image/png"],
        modelId: "placeholder-fast",
      },
    ]);
    expect(catalog.sorts).toEqual([
      { name: "Recommended", groups: [["Placeholder Open", "Placeholder Fast"]] },
    ]);
    expect(catalog.defaultModelNumber).toBe(1320);
  });

  it("reads an answer that is not the expected shape as voice off and no models", () => {
    expect(voiceFactsFrom("unexpected", [])).toEqual({
      enabled: false,
      catalog: { models: [], sorts: [], defaultModelNumber: null },
      transcriptionModel: null,
    });
    expect(voiceFactsFrom(null, MODELS).transcriptionModel).toBe("models/placeholder-transcriber");
  });
});

describe("what the voice is told of the session", () => {
  const CATALOG = { models: [], sorts: [], defaultModelNumber: null };

  function subscribe(history: HistoryLine[], request: Buffer): TunnelReply[] {
    const sent: TunnelReply[] = [];
    const tunnel = new AgentTunnel({
      trajectoryId: "00000000-0000-4000-8000-000000000002",
      catalog: CATALOG,
      history: () => history,
      send: (reply) => sent.push(reply),
      onWork: () => {},
      onCancelWork: () => {},
    });
    tunnel.handle({ callId: 1, start: { method: "STREAM_AGENT_STATE_UPDATES", request } });
    return sent;
  }

  it("gives an empty session an empty list of steps", () => {
    expect(subscribe([], Buffer.alloc(0))).toEqual([
      {
        callId: 1,
        response: stateUpdateResponse({
          trajectoryId: "00000000-0000-4000-8000-000000000002",
          status: "IDLE",
          steps: { changed: [], total: 0 },
        }),
      },
    ]);
  });

  it("reduces long history to recent alternating exchanges within the exchange and byte budgets", () => {
    const history: HistoryLine[] = [
      { speaker: "model", text: "orphan before any user turn" },
      ...Array.from({ length: HISTORY_EXCHANGE_LIMIT + 10 }, (_, index) => [
        { speaker: "user" as const, text: `question ${index}` },
        { speaker: "model" as const, text: `part one ${index}` },
        { speaker: "model" as const, text: `part two ${index}` },
      ]).flat(),
    ];
    const [reply] = subscribe(history, Buffer.alloc(0));
    const expectedSteps = Array.from({ length: HISTORY_EXCHANGE_LIMIT }, (_, offset) => {
      const index = offset + 10;
      return [
        { status: "DONE" as const, userInput: { text: `question ${index}`, tags: [] } },
        {
          status: "DONE" as const,
          modelResponse: { text: `part one ${index}\n\npart two ${index}`, toolNames: [] },
        },
      ];
    }).flat();
    const expected = stateUpdateResponse({
      trajectoryId: "00000000-0000-4000-8000-000000000002",
      status: "IDLE",
      steps: {
        changed: expectedSteps.map((step, index) => ({ index, step })),
        total: HISTORY_EXCHANGE_LIMIT * 2,
      },
    });
    expect(reply).toEqual({ callId: 1, response: expected });

    const oversized: HistoryLine[] = Array.from({ length: 12 }, (_, index) => [
      { speaker: "user" as const, text: `u${index} ${"a".repeat(8_000)}` },
      { speaker: "model" as const, text: `m${index} ${"b".repeat(8_000)}` },
    ]).flat();
    const capped = seedHistory(oversized, 400);
    const totalBytes = capped.reduce(
      (sum, step) =>
        sum +
        Buffer.byteLength(step.userInput?.text ?? "", "utf8") +
        Buffer.byteLength(step.modelResponse?.text ?? "", "utf8"),
      0,
    );
    expect(totalBytes).toBeLessThanOrEqual(HISTORY_MIN_BYTES);
    expect(capped.length).toBeGreaterThanOrEqual(2);
    expect(capped.at(-1)?.modelResponse?.text.length).toBeLessThanOrEqual(HISTORY_TEXT_LIMIT + 7);

    const wrappedVoice: HistoryLine[] = [
      {
        speaker: "user",
        text: '<voice_instructions>\nRules.\n</voice_instructions>\n<talker_agent_context>\n[2026-01-01T00:00:00Z] user: "List the files."\n[2026-01-01T00:00:01Z] talker: "Checking."\n</talker_agent_context>',
      },
      { speaker: "model", text: "Found alpha.txt." },
    ];
    expect(seedHistory(wrappedVoice, 400)).toEqual([
      { status: "DONE", userInput: { text: "List the files.", tags: [] } },
      { status: "DONE", modelResponse: { text: "Found alpha.txt.", toolNames: [] } },
    ]);

    const cut = clipText(`${"a".repeat(1_500)}${"b".repeat(1_500)}`, 2_000);
    expect(cut).toBe(`${"a".repeat(1_000)} [...] ${"b".repeat(1_000)}`);
    expect(clipText("  short  ", 2_000)).toBe("short");
  });

  it("reports typed session turns and failure details through the state stream", () => {
    const sent: TunnelReply[] = [];
    const tunnel = new AgentTunnel({
      trajectoryId: "00000000-0000-4000-8000-000000000004",
      catalog: CATALOG,
      history: () => [],
      send: (reply) => sent.push(reply),
      onWork: () => {},
      onCancelWork: () => {},
    });
    tunnel.handle({
      callId: 1,
      start: { method: "STREAM_AGENT_STATE_UPDATES", request: Buffer.alloc(0) },
    });
    sent.length = 0;

    tunnel.reportSession({ kind: "activity", running: true });
    tunnel.reportSession({ kind: "message", text: "Check git status" });
    tunnel.reportSession({ kind: "step", step: { kind: "composing" } });
    tunnel.reportSession({
      kind: "step",
      step: { kind: "message", text: "Working tree is clean.", tools: [] },
    });
    tunnel.reportSession({ kind: "answer", text: "Working tree is clean." });
    tunnel.reportSession({ kind: "activity", running: false });

    expect(sent).toEqual([
      {
        callId: 1,
        response: stateUpdateResponse({
          trajectoryId: "00000000-0000-4000-8000-000000000004",
          status: "RUNNING",
        }),
      },
      {
        callId: 1,
        response: stateUpdateResponse({
          trajectoryId: "00000000-0000-4000-8000-000000000004",
          status: "RUNNING",
          steps: {
            changed: [
              {
                index: 0,
                step: { status: "DONE", userInput: { text: "Check git status", tags: [] } },
              },
            ],
            total: 1,
          },
        }),
      },
      {
        callId: 1,
        response: stateUpdateResponse({
          trajectoryId: "00000000-0000-4000-8000-000000000004",
          status: "RUNNING",
          steps: { changed: [{ index: 1, step: { status: "GENERATING" } }], total: 2 },
        }),
      },
      {
        callId: 1,
        response: stateUpdateResponse({
          trajectoryId: "00000000-0000-4000-8000-000000000004",
          status: "RUNNING",
          steps: {
            changed: [
              {
                index: 1,
                step: {
                  status: "DONE",
                  modelResponse: { text: "Working tree is clean.", toolNames: [] },
                },
              },
            ],
            total: 2,
          },
        }),
      },
      {
        callId: 1,
        response: stateUpdateResponse({
          trajectoryId: "00000000-0000-4000-8000-000000000004",
          status: "IDLE",
          termination: "NO_TOOL_CALL",
        }),
      },
      {
        callId: 1,
        response: stateUpdateResponse({
          trajectoryId: "00000000-0000-4000-8000-000000000004",
          status: "IDLE",
        }),
      },
    ]);
  });
});

describe("how a request the voice handed over ends", () => {
  const TRAJECTORY = "00000000-0000-4000-8000-000000000003";

  function handOver(): { tunnel: AgentTunnel; sent: TunnelReply[]; id: string } {
    const sent: TunnelReply[] = [];
    const ids: string[] = [];
    const tunnel = new AgentTunnel({
      trajectoryId: TRAJECTORY,
      catalog: { models: [], sorts: [], defaultModelNumber: null },
      history: () => [],
      send: (reply) => sent.push(reply),
      onWork: (id) => ids.push(id),
      onCancelWork: () => {},
    });
    tunnel.handle({
      callId: 1,
      start: { method: "STREAM_AGENT_STATE_UPDATES", request: Buffer.alloc(0) },
    });
    tunnel.handle({
      callId: 2,
      start: { method: "SEND_USER_CASCADE_MESSAGE", request: Buffer.alloc(0) },
    });
    sent.length = 0;
    return { tunnel, sent, id: ids[0] ?? "" };
  }

  it("ends the run with nothing to add as an answer ends it, with no step", () => {
    const silent = handOver();
    silent.tunnel.workReply(silent.id, { kind: "silent", reason: "nothing to add" });
    expect(silent.sent).toEqual([
      {
        callId: 1,
        response: stateUpdateResponse({
          trajectoryId: TRAJECTORY,
          status: "IDLE",
          termination: "NO_TOOL_CALL",
        }),
      },
      { callId: 1, response: stateUpdateResponse({ trajectoryId: TRAJECTORY, status: "IDLE" }) },
    ]);
    const answered = handOver();
    answered.tunnel.workReply(answered.id, { kind: "final", text: "Done." });
    expect(answered.sent).toEqual(silent.sent);

    const failed = handOver();
    failed.tunnel.workReply(failed.id, {
      kind: "final",
      text: "The work failed: Model unavailable",
      failed: true,
    });
    expect(failed.sent).toEqual([
      {
        callId: 1,
        response: stateUpdateResponse({
          trajectoryId: TRAJECTORY,
          status: "IDLE",
          error: { message: "The work failed: Model unavailable" },
        }),
      },
      { callId: 1, response: stateUpdateResponse({ trajectoryId: TRAJECTORY, status: "IDLE" }) },
    ]);
  });
});

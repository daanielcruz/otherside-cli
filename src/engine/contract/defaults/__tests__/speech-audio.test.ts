import { beforeAll, describe, expect, it } from "bun:test";
import { listProviderConfigs } from "@/engine/contract/registry.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { lineToRecords } from "@/engine/session/record/reader.ts";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { SessionChain } from "@/engine/session/record/state.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { admitSpeech, forgetSpeech } from "../speech-audio.ts";

beforeAll(() => registerAllProviders());

const CLIP_DATA = Buffer.from("placeholder recording of spoken words").toString("base64");
const REQUEST = "List the files of the sample folder.";
const speech: ContentBlock = {
  type: "audio",
  source: { type: "base64", media_type: "audio/wav", data: CLIP_DATA },
  durationSeconds: 2.5,
};
const spoken: Message = { role: "user", content: [{ type: "text", text: REQUEST }, speech] };
const LISTENING_MODEL = "gemini-4-carbon";

function text(value: string): Message {
  return { role: "user", content: [{ type: "text", text: value }] };
}

const toolRound: Message[] = [
  { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "Bash", input: {} }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "none" }] },
];
const answered: Message[] = [
  ...toolRound,
  { role: "assistant", content: [{ type: "text", text: "The folder is empty." }] },
];

function context(
  provider: RequestContext["provider"],
  model: string,
  extra: Partial<RequestContext> = {},
): RequestContext {
  return {
    provider,
    model,
    sessionId: "speech-session-placeholder",
    cwd: "/workspace/project",
    effort: null,
    permissionMode: "default",
    ...extra,
  };
}

function carriesSpeech(messages: readonly Message[]): boolean {
  return messages.some((message) => message.content.some((block) => block.type === "audio"));
}

const open = { modelListens: true, mainConversation: true };

describe("where recorded speech may go", () => {
  it("stays beside its words through the turn's tool rounds", () => {
    expect(admitSpeech([spoken], open)).toEqual([spoken]);
    expect(admitSpeech([spoken, ...toolRound], open)[0]).toBe(spoken);
  });

  it("is dropped, text kept, for a model that does not listen, an agent, and an internal request", () => {
    for (const route of [
      { modelListens: false, mainConversation: true },
      { modelListens: true, mainConversation: false },
    ]) {
      const [message] = admitSpeech([spoken, ...toolRound], route);
      expect(message?.content).toEqual([{ type: "text", text: REQUEST }]);
    }
  });

  it("is dropped once any later words follow: the next turn, a summary request, an agent's task, a title request", () => {
    for (const later of [
      "And now count them.",
      "Summarize the conversation so far.",
      "You are a sub-agent. Search the folder.",
      "Write a title for this conversation.",
    ]) {
      const admitted = admitSpeech([spoken, ...answered, text(later)], open);
      expect(carriesSpeech(admitted)).toBe(false);
      expect(admitted[0]?.content).toEqual([{ type: "text", text: REQUEST }]);
      expect(admitted.at(-1)).toEqual(text(later));
    }
  });

  it("leaves a conversation without speech untouched, and forgets it in place when the turn is over", () => {
    const plain = [text("hello")];
    expect(admitSpeech(plain, open)).toBe(plain);
    const live = [spoken, ...answered];
    forgetSpeech(live);
    expect(carriesSpeech(live)).toBe(false);
    expect(live[0]?.content).toEqual([{ type: "text", text: REQUEST }]);
    expect(live).toHaveLength(4);
  });
});

describe("recorded speech in each provider's request", () => {
  const body = (ctx: RequestContext, messages: Message[]): string =>
    JSON.stringify(providers.get(ctx.provider).translateRequest(ctx, messages, []));

  it("goes to the listening model as inline audio after the request's text", () => {
    const request = providers
      .get("antigravity")
      .translateRequest(context("antigravity", LISTENING_MODEL), [spoken, ...toolRound], []);
    const contents = (request as { contents: Array<{ role: string; parts: unknown[] }> }).contents;
    const [first] = contents;
    expect(first?.role).toBe("user");
    expect(first?.parts).toHaveLength(2);
    expect(JSON.stringify(first?.parts[0])).toContain(REQUEST);
    expect(first?.parts[1]).toEqual({ inlineData: { mimeType: "audio/wav", data: CLIP_DATA } });
  });

  it("goes to no agent, no internal request and no later turn of the listening model", () => {
    const listening = (extra: Partial<RequestContext>, messages: Message[]) =>
      body(context("antigravity", LISTENING_MODEL, extra), messages);
    for (const sent of [
      listening({ agentId: "agent-placeholder" }, [spoken]),
      listening({ disableThinking: true }, [spoken]),
      listening({}, [spoken, ...answered, text("Summarize the conversation so far.")]),
      listening({}, [spoken, ...answered, text("And now count them.")]),
    ]) {
      expect(sent).not.toContain(CLIP_DATA);
      expect(sent).toContain(REQUEST);
    }
  });

  it("goes to no model whose facts do not say it listens, on any provider, and the text still does", () => {
    const checked: string[] = [];
    for (const config of listProviderConfigs()) {
      const id = config.provider.id;
      for (const entry of providers.get(id).defaultModels()) {
        if (config.audioAnalysis?.models.includes(entry.id)) continue;
        const sent = body(context(id, entry.id), [spoken, ...toolRound]);
        expect(sent).not.toContain(CLIP_DATA);
        expect(sent).toContain(REQUEST);
        checked.push(`${id}/${entry.id}`);
      }
    }
    expect(checked).toContain("antigravity/gemini-4-hydrogen");
    expect(checked).toContain("antigravity/gemini-4-neon");
    expect(checked).toContain("antigravity/claude-opus-5-5");
    expect(new Set(checked.map((route) => route.split("/")[0])).size).toBeGreaterThanOrEqual(4);
  });

  it("is not read by any other provider's own translator even when handed the block", () => {
    let handed = 0;
    for (const config of listProviderConfigs()) {
      if (config.provider.id === "antigravity") continue;
      const model = providers.get(config.provider.id).defaultModels()[0]?.id;
      if (model === undefined || config.translateRequest === undefined) continue;
      const sent = JSON.stringify(
        config.translateRequest(context(config.provider.id, model), [spoken, ...toolRound], []),
      );
      handed += 1;
      expect(sent).not.toContain(CLIP_DATA);
      expect(sent).toContain(REQUEST);
    }
    expect(handed).toBeGreaterThanOrEqual(4);
  });
});

describe("recorded speech and the session record", () => {
  it("is never written: the line keeps the text and that speech was attached, and a reread turn is text", () => {
    const line = serializeRecord(
      {
        type: "user_message",
        ts: "2030-01-01T00:00:00.000Z",
        content: REQUEST,
        fromVoice: true,
        speechAttached: true,
        modelContent: [{ type: "text", text: REQUEST }, speech, { type: "text", text: "context" }],
      },
      new SessionChain(),
      { sessionId: "speech-session-placeholder", cwd: "/workspace/project" },
    );
    expect(line).not.toContain(CLIP_DATA);
    expect(line).not.toContain('"audio"');
    const records = lineToRecords(line);
    expect(records[0]).toMatchObject({ content: REQUEST, fromVoice: true, speechAttached: true });
    const messages = sessionRecordsToMessages(records);
    expect(carriesSpeech(messages)).toBe(false);
    expect(JSON.stringify(messages)).toContain(REQUEST);
  });
});

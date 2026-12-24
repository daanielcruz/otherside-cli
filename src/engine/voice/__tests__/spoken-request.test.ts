import { describe, expect, it } from "bun:test";
import { spokenRequestWords, spokenRowText, VoiceChatLog } from "../voice-chat.ts";

// The shapes a voice service hands work over in: instructions and a dated log of the exchange,
// the user's last line being the request; a later request carries only the log since the last.
const FIRST_REQUEST = `<voice_instructions>
With <talker_agent_context>, a live voice handles casual chat, sends tasks here, and speaks your reply.
</voice_instructions>
<talker_agent_context>
[2030-01-01T09:10:32-08:00] user: "Can you hear me?"
[2030-01-01T09:10:33-08:00] talker: "I can hear you."
[2030-01-01T09:10:40-08:00] user: "Can you see the files in this, in this chat here?"
user: "Check which files are in the workspace and in the current chat."
[2030-01-01T09:10:44-08:00] talker: "Checking the files in our"
</talker_agent_context>`;

const SECOND_REQUEST = `<talker_agent_context>
[2030-01-01T09:10:45-08:00] talker: "context now. You attached no file in this chat. What I see is the project folder."
[2030-01-01T09:10:58-08:00] user: "so read me the agents file"
user: "Read the AGENTS.md file in the project."
[2030-01-01T09:11:02-08:00] talker: "Getting that file to read it."
</talker_agent_context>`;

describe("the words of a request handed over by voice", () => {
  it("is the user's last line in the log when the request is only markup", () => {
    expect(spokenRequestWords(FIRST_REQUEST)).toBe(
      "Check which files are in the workspace and in the current chat.",
    );
  });

  it("never takes the voice's own lines, such as its reading of the last answer", () => {
    expect(spokenRequestWords(SECOND_REQUEST)).toBe("Read the AGENTS.md file in the project.");
  });

  it("is the text outside the markup when there is any", () => {
    expect(spokenRequestWords("<voice_instructions>x</voice_instructions>\nList the files.")).toBe(
      "List the files.",
    );
    expect(spokenRequestWords("What is this project about?")).toBe("What is this project about?");
  });

  it("is empty when the request names no words, and its row then shows all of it", () => {
    const bare = '<talker_agent_context>\ntalker: "one moment"\n</talker_agent_context>';
    expect(spokenRequestWords(bare)).toBe("");
    expect(spokenRowText(bare)).toBe(bare);
  });
});

describe("the conversation log of a voice request", () => {
  it("names the request in the conversation's transcript line", () => {
    const log = new VoiceChatLog(() => Date.parse("2030-01-01T17:10:45.000Z"));
    log.hear({ kind: "work", request: { id: "work-1", text: SECOND_REQUEST } });
    expect(log.lines).toEqual([
      {
        speaker: "work",
        at: "2030-01-01T17:10:45.000Z",
        request: "Read the AGENTS.md file in the project.",
      },
    ]);
  });

  it("marks each spoken line a request was made from, and only those", () => {
    const log = new VoiceChatLog(() => Date.parse("2030-01-01T17:10:45.000Z"));
    const said = (lineId: string, text: string) =>
      log.hear({ kind: "transcript", speaker: "user", turnId: lineId, text, final: true, lineId });
    said("line-a", "Can you hear me?");
    said("line-b", "Create a notes file");
    said("line-c", "with the word hello");
    log.hear({
      kind: "work",
      request: {
        id: "work-1",
        text: "Create notes.txt with hello",
        fromLines: ["line-b", "line-c"],
      },
    });
    expect(
      log.lines.map((line) => (line.speaker === "work" ? "work" : (line.becameWork ?? false))),
    ).toEqual([false, true, true, "work"]);
  });
});

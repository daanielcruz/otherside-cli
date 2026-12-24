import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { appendRecord } from "../append.ts";
import { persistLocalCommand } from "../local-command.ts";
import { nowIso, Session } from "../record/index.ts";

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "local-command-"));
});

afterEach(() => {
  removeScratch(base);
});

describe("persistLocalCommand", () => {
  it("records the three-block shape for a direct-set effort command", async () => {
    const session = new Session("session-lc", base);
    await persistLocalCommand({
      session,
      commandName: "effort",
      args: "high",
      stdout: "Set effort level to high",
      provider: "anthropic",
      model: "claude-sonnet-5",
      permissionMode: "default",
    });

    expect(session.messages.length).toBe(3);
    const texts = session.messages.map((m) => {
      const block = m.content[0];
      return block?.type === "text" ? block.text : "";
    });
    expect(texts[0]).toStartWith("<local-command-caveat>");
    expect(texts[0]).toEndWith("</local-command-caveat>");
    expect(texts[1]).toContain("<command-name>/effort</command-name>");
    expect(texts[1]).toContain("<command-args>high</command-args>");
    expect(texts[2]).toBe("<local-command-stdout>Set effort level to high</local-command-stdout>");

    const userRecords = session.records.filter((r) => r.type === "user_message");
    expect(userRecords.length).toBe(3);
    const stdoutRecord = userRecords[2];
    if (stdoutRecord?.type !== "user_message") throw new Error("expected user_message record");
    expect(stdoutRecord.content).toContain("<local-command-stdout>");
  });

  it("stays ahead of whatever is appended while its records are still being written", async () => {
    const session = new Session("session-lc-order", base);
    const command = persistLocalCommand({
      session,
      commandName: "model",
      args: "",
      stdout: "Set model to Opus 5",
    });
    session.messages.push({ role: "user", content: [{ type: "text", text: "next prompt" }] });
    const prompt = appendRecord(session, {
      type: "user_message",
      ts: nowIso(),
      content: "next prompt",
    });
    await Promise.all([command, prompt]);

    const lastMessage = session.messages.at(-1)?.content[0];
    expect(session.messages).toHaveLength(4);
    expect(lastMessage?.type === "text" ? lastMessage.text : "").toBe("next prompt");
    const contents = session.records.flatMap((r) => (r.type === "user_message" ? [r.content] : []));
    expect(contents).toHaveLength(4);
    expect(contents[2]).toContain(
      "<local-command-stdout>Set model to Opus 5</local-command-stdout>",
    );
    expect(contents[3]).toBe("next prompt");
  });
});

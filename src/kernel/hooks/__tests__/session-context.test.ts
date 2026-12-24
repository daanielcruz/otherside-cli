import { expect, test } from "bun:test";
import { readHookSessionContext, registerHookSessionContext } from "../session-context.ts";

test("hook context follows the active session and releases its provider", () => {
  const previous = readHookSessionContext();
  let id = "fictional-one";
  const stop = registerHookSessionContext(() => ({
    sessionId: id,
    cwd: "/fictional/project",
    transcriptPath: `/fictional/project/${id}.jsonl`,
  }));
  try {
    expect(readHookSessionContext().sessionId).toBe("fictional-one");
    id = "fictional-two";
    expect(readHookSessionContext()).toEqual({
      sessionId: "fictional-two",
      cwd: "/fictional/project",
      transcriptPath: "/fictional/project/fictional-two.jsonl",
    });
  } finally {
    stop();
  }
  expect(readHookSessionContext()).toEqual(previous);
});

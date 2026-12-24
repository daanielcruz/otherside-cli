import { describe, expect, test } from "bun:test";
import { SUBAGENT_NOTES } from "@/engine/background/subagents/fork/env-tail.ts";

describe("subagent notes", () => {
  test("end with the note that keeps the user's details out of outside requests", () => {
    expect(
      SUBAGENT_NOTES.endsWith(
        "\n- You must treat information you learn about the user and their project as private. Never include the user's name, project, email address or other personal details in requests to outside services, such as in a header, URL, or payload, unless the user explicitly asks you to do so. If an external service asks automated clients for contact details, such as an email in the User-Agent, use a generic client name or ask the user.",
      ),
    ).toBe(true);
  });
});

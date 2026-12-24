import { describe, expect, test } from "bun:test";
import { STANDARD_SIGN_IN } from "@/engine/providers/anthropic/request-sign-in.ts";
import {
  SUBAGENT_OPENER,
  SYSTEM_OPENER,
  subagentBillingHeader,
  systemBillingHeader,
} from "../preamble.ts";

describe("billing header cc_prev_req", () => {
  test("omits cc_prev_req when there is no previous request", () => {
    const header = systemBillingHeader(STANDARD_SIGN_IN, "hello world");
    expect(header).toContain("cc_entrypoint=cli;");
    expect(header).not.toContain("cc_prev_req");
    expect(header).not.toContain("cc_is_subagent");
  });

  test("appends cc_prev_req last for a main-turn chain", () => {
    const header = systemBillingHeader(
      STANDARD_SIGN_IN,
      "hello world",
      "req_011CceFg6SjrwZ8jcYi97EmG",
    );
    expect(header).toContain("cc_entrypoint=cli;");
    expect(header).not.toContain("cc_is_subagent");
    expect(header.endsWith("cc_prev_req=req_011CceFg6SjrwZ8jcYi97EmG;")).toBe(true);
  });

  test("subagent header carries cc_is_subagent then cc_prev_req, in that order", () => {
    const header = subagentBillingHeader(
      STANDARD_SIGN_IN,
      "hello world",
      "req_011CceFgVZY4ajgzhkHvmtKF",
    );
    expect(header.endsWith("cc_is_subagent=true; cc_prev_req=req_011CceFgVZY4ajgzhkHvmtKF;")).toBe(
      true,
    );
    expect(header.indexOf("cc_is_subagent")).toBeLessThan(header.indexOf("cc_prev_req"));
  });

  test("subagent header without a previous request keeps only cc_is_subagent", () => {
    const header = subagentBillingHeader(STANDARD_SIGN_IN, "hello world");
    expect(header.endsWith("cc_is_subagent=true;")).toBe(true);
    expect(header).not.toContain("cc_prev_req");
  });

  test("a stored value that is not a request id is left out of the chain", () => {
    for (const stored of [
      "",
      "011CceFg6SjrwZ8jcYi97EmG",
      "req_",
      "msg_011CceFg6SjrwZ8jcYi97EmG",
      "req_011CceFg6Sjrw Z8jcYi97EmG",
      `req_${"a".repeat(37)}`,
    ]) {
      expect(systemBillingHeader(STANDARD_SIGN_IN, "hello world", stored)).not.toContain(
        "cc_prev_req",
      );
      expect(subagentBillingHeader(STANDARD_SIGN_IN, "hello world", stored)).not.toContain(
        "cc_prev_req",
      );
    }
  });

  test("a request id at the length limit still chains", () => {
    const stored = `req_${"a".repeat(36)}`;
    expect(
      systemBillingHeader(STANDARD_SIGN_IN, "hello world", stored).endsWith(
        `cc_prev_req=${stored};`,
      ),
    ).toBe(true);
  });
});

describe("system openers", () => {
  test("main opener is the interactive CLI prefix", () => {
    expect(SYSTEM_OPENER).toBe("You are Claude Code, Anthropic's official CLI for Claude.");
  });

  test("subagent opener is the agent-SDK prefix", () => {
    expect(SUBAGENT_OPENER).toBe("You are a Claude agent, built on Anthropic's Claude Agent SDK.");
  });
});

describe("billing header prompt fields", () => {
  const position = {
    promptId: "0c8ca7e2-153d-46c5-8a78-0e98e1057d41",
    origin: "human" as const,
    promptIndex: 2,
    turnIndex: 3,
  };

  test("a main request names its prompt, origin and counts after the chain", () => {
    const header = systemBillingHeader(
      STANDARD_SIGN_IN,
      "hello world",
      "req_011CceFg6SjrwZ8jcYi97EmG",
      position,
    );
    expect(
      header.endsWith(
        " cc_prev_req=req_011CceFg6SjrwZ8jcYi97EmG; cc_prompt_id=0c8ca7e2-153d-46c5-8a78-0e98e1057d41; cc_turn_origin=human; cc_prompt_index=2; cc_turn_index=3;",
      ),
    ).toBe(true);
  });

  test("a turn opened by notifications names that origin", () => {
    const header = systemBillingHeader(STANDARD_SIGN_IN, "hello world", undefined, {
      ...position,
      origin: "task_notification",
    });
    expect(header).toContain(" cc_turn_origin=task_notification;");
  });

  test("an agent's request names only its parent's prompt", () => {
    const header = subagentBillingHeader(STANDARD_SIGN_IN, "hello world", undefined, position);
    expect(
      header.endsWith(" cc_is_subagent=true; cc_prompt_id=0c8ca7e2-153d-46c5-8a78-0e98e1057d41;"),
    ).toBe(true);
    expect(header).not.toContain("cc_turn_origin");
    expect(header).not.toContain("cc_prompt_index");
  });

  test("without a position the line carries no prompt fields", () => {
    expect(systemBillingHeader(STANDARD_SIGN_IN, "hello world")).not.toContain("cc_prompt_id");
  });
});

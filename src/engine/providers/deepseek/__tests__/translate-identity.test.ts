import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { translateRequestDeepseek } from "@/engine/providers/deepseek/translate.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

registerAllProviders();

const ANTHROPIC_ACCOUNT = "00000000-0000-4000-8000-0000000000aa";

let scratchDir: string;
let priorConfigDir: string | undefined;

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), "deepseek-identity-"));
  priorConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = scratchDir;
  writeFileSync(
    join(scratchDir, "credentials.json"),
    JSON.stringify({ anthropic: { accessToken: "fake", accountUuid: ANTHROPIC_ACCOUNT } }),
  );
});

afterAll(() => {
  if (priorConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = priorConfigDir;
  removeScratch(scratchDir);
});

describe("deepseek request identity", () => {
  it("never carries the Anthropic account or this machine's device id", () => {
    const ctx = {
      provider: "deepseek",
      model: "deepseek-v4-pro",
      effort: "high",
      permissionMode: "default",
      sessionId: "deepseek-identity",
      cwd: "/tmp",
    } as unknown as RequestContext;
    const body = translateRequestDeepseek(
      ctx,
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      [],
    ) as { metadata: { user_id: string } };

    expect(body.metadata.user_id).not.toContain(ANTHROPIC_ACCOUNT);
    expect(JSON.parse(body.metadata.user_id)).toEqual({
      device_id: "",
      account_uuid: "",
      session_id: "deepseek-identity",
    });
  });
});

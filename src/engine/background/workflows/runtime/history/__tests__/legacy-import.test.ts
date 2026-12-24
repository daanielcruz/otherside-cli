import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveLegacyAgentCacheKey } from "../../subagent/agent-cache-key.ts";
import { createWorkflowSubagentBridge } from "../../subagent/bridge.ts";
import { matchLegacyAgent } from "../../subagent/legacy-import.ts";
import { WorkflowRunLedger } from "../run-ledger.ts";

test("v5 transcripts prove scope and semantic compatibility after route and chain changes", async () => {
  const folder = await mkdtemp(join(tmpdir(), "workflow-import-"));
  try {
    const originalOptions = {
      provider: "codex",
      model: "original-model",
      effort: "high",
      schema: { type: "string" },
    };
    let previous = "";
    const records = ["first", "second"].map((prompt, index) => {
      const key = deriveLegacyAgentCacheKey(
        prompt,
        originalOptions,
        `root/agent:${index}`,
        previous,
        "default",
      );
      previous = key;
      return { type: "result" as const, key, agentId: `old-${index}`, result: `saved:${prompt}` };
    });
    const document = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
    await writeFile(join(folder, "journal.jsonl"), document);
    for (const [index, prompt] of ["first", "second"].entries())
      await writeFile(
        join(folder, `agent-old-${index}.jsonl`),
        `${JSON.stringify({ type: "user_message", message: { content: prompt }, _os: { route: { provider: "codex", model: "original-model" } } })}\n`,
      );
    const ledger = new WorkflowRunLedger(folder);
    const index = await ledger.recoverIndex();
    expect(index.legacyInputs.size).toBe(2);
    let calls = 0;
    const bridge = await createWorkflowSubagentBridge({
      ctx: {
        provider: "codex",
        model: "unavailable-model",
        effort: null,
        permissionMode: "default",
        sessionId: "fixture",
        cwd: folder,
        multiProvider: false,
      },
      runId: "wf_fixture",
      parentToolCallId: "fixture",
      signal: new AbortController().signal,
      runLog: { ...index, persistRecord: (record) => ledger.storeRecord(record) },
      runFork: async () => {
        calls++;
        return { output: "unexpected", isError: false };
      },
    });
    for (const prompt of ["first", "second"])
      expect(
        await bridge.agent(prompt, {
          provider: "deepseek",
          model: "new-model",
          effort: "medium",
          schema: { type: "string" },
          throwOnError: true,
        }),
      ).toBe(`saved:${prompt}`);
    expect(calls).toBe(0);
    expect((await readFile(join(folder, "journal.jsonl"), "utf8")).startsWith(document)).toBe(true);
    expect(
      (await ledger.recoverIndex()).events.filter((event) => event.type === "succeeded"),
    ).toHaveLength(2);
    expect(
      matchLegacyAgent({
        prompt: "first",
        rawOptions: { schema: { type: "number" } },
        path: "root/agent:0",
        previous: "",
        inputs: index.legacyInputs,
        outputs: index.outputsByCacheKey,
        priorKeys: index.outputsByCacheKey.keys(),
      }),
    ).toBeUndefined();
    expect(
      matchLegacyAgent({
        prompt: "first",
        rawOptions: originalOptions,
        path: "root/parallel:0:items:1/item:0/agent:0",
        previous: "",
        inputs: index.legacyInputs,
        outputs: index.outputsByCacheKey,
        priorKeys: index.outputsByCacheKey.keys(),
      }),
    ).toBeUndefined();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

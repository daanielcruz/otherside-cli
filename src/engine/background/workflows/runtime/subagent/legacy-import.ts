import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isErrno } from "@/kernel/std/errno.ts";
import { EFFORT_LEVEL_VALUES } from "@/kernel/std/types/effort.ts";
import type { WorkflowOutputRecord } from "../history/run-ledger.ts";
import { deriveLegacyAgentCacheKey, LEGACY_ROUTE_MODES } from "./agent-cache-key.ts";
import { isPlainObject } from "./agent-options.ts";

export interface LegacyAgentInput {
  key: string;
  prompt: string;
  provider?: string;
  model?: string;
}

export async function readLegacyAgentInput(
  runFolder: string,
  key: string,
  agentId: string,
): Promise<LegacyAgentInput | undefined> {
  if (!/^[a-zA-Z0-9_-]+$/.test(agentId)) return undefined;
  for (const folder of [runFolder, join(runFolder, "..", "..")]) {
    let document: string;
    try {
      document = await readFile(join(folder, `agent-${agentId}.jsonl`), "utf8");
    } catch (error) {
      if (isErrno(error, "ENOENT")) continue;
      throw error;
    }
    for (const line of document.split("\n")) {
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isPlainObject(row) || !isPlainObject(row.message) || row.type !== "user_message")
        continue;
      const content = row.message.content;
      const prompt =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .flatMap((part) =>
                  isPlainObject(part) && part.type === "text" && typeof part.text === "string"
                    ? [part.text]
                    : [],
                )
                .join("\n")
            : undefined;
      if (!prompt) continue;
      const route = isPlainObject(row._os) && isPlainObject(row._os.route) ? row._os.route : {};
      return {
        key,
        prompt,
        ...(typeof route.provider === "string" ? { provider: route.provider } : {}),
        ...(typeof route.model === "string" ? { model: route.model } : {}),
      };
    }
  }
  return undefined;
}

/** A digest match proves the original scope and semantic options without reversing the hash. */
export function matchLegacyAgent(input: {
  prompt: string;
  rawOptions: unknown;
  path: string;
  previous: string;
  inputs: Map<string, LegacyAgentInput>;
  outputs: Map<string, WorkflowOutputRecord>;
  priorKeys: Iterable<string>;
}): { key: string; output?: WorkflowOutputRecord } | undefined {
  const options = isPlainObject(input.rawOptions) ? input.rawOptions : {};
  const previous = [...new Set([input.previous, "", ...input.priorKeys])];
  const matches: string[] = [];
  for (const candidate of input.inputs.values()) {
    if (candidate.prompt !== input.prompt) continue;
    const models = [...new Set([candidate.model, options.model, undefined])];
    const providers = [...new Set([candidate.provider, options.provider, undefined])];
    const efforts = [...new Set([options.effort, undefined, ...EFFORT_LEVEL_VALUES])];
    let matched = false;
    search: for (const model of models)
      for (const provider of providers)
        for (const effort of efforts)
          for (const throwOnError of [options.throwOnError, undefined, true, false]) {
            const originalOptions = { ...options, model, provider, effort, throwOnError };
            for (const mode of LEGACY_ROUTE_MODES)
              for (const prev of previous) {
                if (
                  deriveLegacyAgentCacheKey(
                    input.prompt,
                    originalOptions,
                    input.path,
                    prev,
                    mode,
                  ) === candidate.key
                ) {
                  matched = true;
                  break search;
                }
              }
          }
    if (matched) matches.push(candidate.key);
  }
  if (matches.length !== 1) return undefined;
  const key = matches[0]!;
  const output = input.outputs.get(key);
  return { key, ...(output ? { output } : {}) };
}

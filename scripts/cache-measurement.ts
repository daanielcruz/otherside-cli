import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Provider } from "@/engine/contract/types.ts";
import * as providers from "@/engine/providers/registry.ts";
import {
  firstDifference,
  replayedThinking,
  type SentRequest,
} from "@/engine/session/opening/__tests__/fork-prefix-fixture.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

export interface MeasuredRequest extends SentRequest {
  inputTokens: number;
  cacheRead: number;
  cacheWritten: number;
  /** What the server says it left out of the request, when it says so. */
  dropped: string | null;
}

/** What a later process needs of a request to compare its own with it. */
export type RequestCost = Omit<MeasuredRequest, "ctx" | "dropped">;

export const measured: MeasuredRequest[] = [];

/** Sends through the provider as it is registered now and notes what each request cost. */
export function measureRequests(provider: ProviderId): void {
  const real = providers.get(provider);
  providers.register({
    ...real,
    startStreamAttempt: (ctx, body) => {
      if (!isRecord(body)) throw new Error("The provider built no request body");
      const request: MeasuredRequest = {
        ctx,
        body: structuredClone(body),
        inputTokens: 0,
        cacheRead: 0,
        cacheWritten: 0,
        dropped: null,
      };
      measured.push(request);
      const attempt = real.startStreamAttempt(ctx, body);
      return {
        ...attempt,
        abort: (...args) => attempt.abort(...args),
        events: (async function* () {
          for await (const event of attempt.events) {
            if (event.kind === "usage") {
              request.inputTokens = event.inputTokens ?? request.inputTokens;
              request.cacheRead = event.cacheReadInputTokens ?? request.cacheRead;
              request.cacheWritten = event.cacheCreationInputTokens ?? request.cacheWritten;
            }
            yield event;
          }
        })(),
      };
    },
  } as Provider);
}

/** The list of dropped blocks is not part of any provider event, so it is read off the raw reply. */
export function watchDroppedBlocks(): void {
  const parse = JSON.parse;
  JSON.parse = (text, reviver) => {
    const value: unknown = parse(text, reviver);
    if (isRecord(value) && value.type === "message_start" && isRecord(value.message)) {
      const listed = value.message.input_transformations ?? value.input_transformations;
      const request = measured.at(-1);
      if (listed !== undefined && request) request.dropped = JSON.stringify(listed);
    }
    return value;
  };
}

export function reportReuse(
  name: string,
  parent: RequestCost,
  child: MeasuredRequest | undefined,
): void {
  if (child === undefined) {
    console.log(`${name}: sent nothing`);
    return;
  }
  const difference = firstDifference(parent, child);
  const thoughts = replayedThinking(parent);
  const kept = replayedThinking(child).slice(0, thoughts.length);
  const same = kept.filter((signature, index) => signature === thoughts[index]).length;
  const cached = parent.cacheRead + parent.cacheWritten;
  const share = cached === 0 ? "" : ` (${Math.round((child.cacheRead / cached) * 100)}% of it)`;
  console.log(
    [
      name,
      `  cache read ${child.cacheRead}, written ${child.cacheWritten}, uncached ${child.inputTokens}`,
      `  cached by the request before: ${cached}${share}`,
      `  its prefix: ${difference === null ? "whole" : `broken at ${difference.part}`}`,
      ...(difference === null
        ? []
        : [`    was: ${difference.parentText}`, `    is:  ${difference.childText}`]),
      `  its thinking sent: ${same} of ${thoughts.length}; dropped by the server: ${child.dropped ?? "nothing listed"}`,
    ].join("\n"),
  );
}

/** A disposable project and session store; settings and sign-in stay the account's own. */
export function liveWorkspace(): { project: string; restore: () => void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "otherside-measure-fork-")));
  const project = join(root, "project");
  mkdirSync(project);
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = join(root, "sessions");
  writeFileSync(join(project, "notes.txt"), "first line\nsecond line\n");
  process.chdir(project);
  return {
    project,
    restore: () => {
      process.chdir(tmpdir());
      rmSync(root, { recursive: true, force: true });
    },
  };
}

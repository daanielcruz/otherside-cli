import type { Provider, RequestBuildOptions } from "@/engine/contract/types.ts";
import { assembleProviderTurn } from "@/engine/translator/assemble.ts";
import { setAssembledTurn } from "@/engine/translator/assembled.ts";
import type { AssembleArgs } from "@/engine/translator/types.ts";
import {
  type StreamRetryOptions,
  streamWithRetry,
} from "@/engine/transport/_infra/classify/retry.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export interface RunRoundParams {
  ctx: RequestContext;
  provider: Provider;
  assemble: Omit<AssembleArgs, "ctx" | "provider">;
  persistAssembledTurn?: boolean;
  onRequestBuilt?: (body: unknown) => void;
  retryOpts?: StreamRetryOptions;
}

export function runRound(params: RunRoundParams): AsyncIterable<ProviderEvent> {
  const { ctx, provider, assemble, persistAssembledTurn, retryOpts } = params;
  return streamWithRetry(
    ctx,
    provider,
    (options?: RequestBuildOptions) => {
      const turn = assembleProviderTurn({ ...assemble, ...options, ctx, provider });
      if (persistAssembledTurn) {
        setAssembledTurn(ctx.sessionId, {
          harness: turn.harness,
          tools: turn.tools,
          route: { provider: ctx.provider, model: ctx.model },
        });
      }
      const body = provider.translateRequest(ctx, turn.messages, turn.tools);
      params.onRequestBuilt?.(body);
      return body;
    },
    retryOpts,
  );
}

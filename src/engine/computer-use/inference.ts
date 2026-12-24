import type { Provider } from "@/engine/contract/types.ts";
import { clearSessionState } from "@/engine/providers/codex/transport/state.ts";
import {
  disposeSocket,
  getPooledSocket,
  socketKeyFor,
} from "@/engine/providers/codex/transport/ws-socket-pool.ts";
import { get } from "@/engine/providers/registry.ts";
import { emptyTokenTotals } from "@/engine/session/usage/provider.ts";
import type { RecordProviderUsageFn } from "@/engine/session/usage/record-provider-usage.ts";
import { sanitizeMessages } from "@/engine/translator/index.ts";
import type { ComposedHarness } from "@/harness/composer/injections.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { AssessmentUnavailable } from "./policy.ts";
import type { WindowRoutes } from "./routes.ts";

interface Inference {
  pin: WindowRoutes["executor"];
  sessionId: string;
  cwd: string;
  signal: AbortSignal;
  record: RecordProviderUsageFn;
  messages: Message[];
  onDelta?: (text: string) => Promise<void>;
}

type Transport = Pick<Provider, "composeMessages" | "translateRequest" | "startStreamAttempt">;

// Each provider lays out its own system preamble. A bare system message skips it and is refused.
function composed(transport: Transport, messages: Message[], ctx: RequestContext) {
  const instructions = messages
    .filter((message) => message.role === "system")
    .flatMap((message) => message.content)
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");
  const harness: ComposedHarness = {
    layers: [{ name: "computer-use", body: instructions }],
    combined: instructions,
    systemBlocks: [{ text: instructions }],
    userPrepend: [],
    midSystemPromotion: "off",
  };
  const conversation = messages.filter((message) => message.role !== "system");
  return transport.composeMessages(harness, sanitizeMessages(conversation), ctx);
}

// A single bounded attempt. A reset loses the decision, never the spend already observed.
export async function requestWindowDecision(
  input: Inference,
  transport: Transport = get(input.pin.route.provider),
) {
  const { pin, messages, signal, sessionId, cwd, record } = input;
  const { provider, model, effort } = pin.route;
  const ctx: RequestContext = {
    provider,
    model,
    effort: effort ?? null,
    permissionMode: "default",
    // The owner before the slash selects the sign-in; the suffix isolates transport continuity.
    sessionId: `${sessionId}/window-${crypto.randomUUID()}`,
    cwd,
    agentic: false,
    disableThinking: true,
    abortSignal: signal,
  };
  signal.throwIfAborted();
  pin.validate();
  const privateId = ctx.sessionId;
  const socketKey = socketKeyFor(ctx);
  const usage = emptyTokenTotals();
  let text = "";
  let stopped = false;
  let failed = false;
  let measured = false;
  let attempt: ReturnType<Transport["startStreamAttempt"]> | undefined;
  const abort = () => attempt?.abort(new Error("Window request cancelled."));
  try {
    const body = transport.translateRequest(ctx, composed(transport, messages, ctx), []);
    pin.validate();
    signal.throwIfAborted();
    attempt = transport.startStreamAttempt(ctx, body);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    for await (const event of attempt.events) {
      if (event.kind === "usage") {
        for (const key of Object.keys(usage) as (keyof typeof usage)[]) {
          const value = event[key];
          if (value !== undefined && Number.isSafeInteger(value) && value >= 0) {
            measured = true;
            usage[key] = Math.max(usage[key], value);
          }
        }
        continue;
      }
      if (signal.aborted || failed) continue;
      if (event.kind === "text_delta") {
        if (stopped || text.length + event.text.length > 8192) failed = true;
        else {
          text += event.text;
          await input.onDelta?.(event.text);
        }
      } else if (event.kind === "message_stop") {
        failed =
          stopped ||
          !!event.refusal ||
          !!event.unconfirmedEnd ||
          !["end_turn", "stop"].includes(event.stop_reason);
        stopped = true;
      } else if (
        event.kind === "error" ||
        event.kind === "quota_exhausted" ||
        event.kind === "stream_reset" ||
        event.kind === "retry_status" ||
        event.kind.startsWith("tool_call")
      )
        failed = true;
    }
  } catch (error) {
    signal.throwIfAborted();
    pin.validate();
    if (
      !failed &&
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string" &&
      /^(ECONNRESET|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN)$/.test(error.code)
    )
      throw new AssessmentUnavailable();
    throw new Error("Window provider request failed.");
  } finally {
    signal.removeEventListener("abort", abort);
    if (provider === "codex") {
      const socket = getPooledSocket(socketKey);
      if (socket) disposeSocket(socketKey, socket);
      clearSessionState(privateId);
    }
    if (attempt)
      record(
        provider,
        model,
        usage.inputTokens,
        usage.outputTokens,
        usage.thoughtTokens,
        usage.cacheCreationInputTokens,
        usage.cacheReadInputTokens,
        { isSideQuestion: true, countRequest: true, estimated: !measured },
      );
  }
  signal.throwIfAborted();
  pin.validate();
  if (failed || !stopped) throw new Error("Window decision incomplete.");
  return text;
}

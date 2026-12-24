import {
  type DesktopImage,
  type DesktopOptions,
  type DesktopTurn,
  desktopInteraction,
  InteractionError,
} from "@/engine/providers/google-cloud/desktop-interaction.ts";
import type { RecordProviderUsageFn } from "@/engine/session/usage/record-provider-usage.ts";
import { type Safety, translateGoogleAction } from "./google-action.ts";
import type { ScreenCommand } from "./screen-command.ts";

export type PlannerFrame = DesktopImage & { width: number; height: number };
export type PlannerResult = { callId: string; error?: string; approved?: boolean };
export type PlannerStep =
  | {
      kind: "action";
      command: ScreenCommand;
      callId: string;
      safety: Safety | undefined;
      intent: string | undefined;
      last: boolean;
    }
  | { kind: "done"; text: string };
type Pending = { name: string; decision: Safety["decision"] | undefined };
export function createGooglePlanner(options: DesktopOptions & { record: RecordProviderUsageFn }) {
  let started = false;
  let previous: string | undefined;
  let constraints = "";
  const pending = new Map<string, Pending>();
  async function* run(turn: DesktopTurn, frame: PlannerFrame): AsyncGenerator<PlannerStep> {
    previous = undefined;
    pending.clear();
    for await (const event of desktopInteraction(options, turn)) {
      if (event.type === "completed") {
        const { input, output, thought, cached } = event.usage;
        options.record(
          "google-cloud",
          options.model,
          input ?? 0,
          output ?? 0,
          thought ?? 0,
          0,
          cached ?? 0,
          {
            isSideQuestion: true,
            countRequest: true,
            estimated: input === undefined || output === undefined,
          },
        );
        if (pending.size) {
          previous = event.id;
          return;
        }
        if (!event.text.trim()) throw new InteractionError("invalid-response");
        yield { kind: "done", text: event.text };
        return;
      }
      const callId = event.id;
      if (pending.has(callId)) throw new InteractionError("invalid-response");
      const { commands, safety, intent } = translateGoogleAction(event, frame);
      pending.set(callId, { name: event.name, decision: safety?.decision });
      for (const [index, command] of commands.entries()) {
        if (options.signal.aborted) throw new InteractionError("aborted");
        yield {
          kind: "action",
          command,
          callId,
          safety,
          intent,
          last: index === commands.length - 1,
        };
      }
    }
  }
  async function* start(goal: string, instructions: string, image: PlannerFrame) {
    if (started) throw new Error("Planner already started.");
    started = true;
    constraints = instructions;
    yield* run({ goal, constraints, image }, image);
  }
  async function* report(outcomes: readonly PlannerResult[], image: PlannerFrame) {
    const byId = new Map(outcomes.map((result) => [result.callId, result]));
    if (!previous || outcomes.length !== pending.size || byId.size !== pending.size)
      throw new Error("Expected one result per pending call.");
    const results = Array.from(pending, ([callId, { name, decision }]) => {
      const outcome = byId.get(callId);
      if (!outcome) throw new Error("Missing call result.");
      const acknowledged = decision === "require_confirmation" && outcome.approved === true;
      if (
        (decision === "blocked" || (decision === "require_confirmation" && !acknowledged)) &&
        !outcome.error
      )
        throw new Error("Cannot report success without permission.");
      return { name, callId, ...(outcome.error ? { error: outcome.error } : {}), acknowledged };
    });
    yield* run({ previous, constraints, image, results }, image);
  }
  return { start, report };
}

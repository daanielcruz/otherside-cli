import {
  type GroupAnswer,
  type GroupQuestion,
  type PendingGroup,
  resolveGroup,
  subscribe,
} from "@/kernel/channels/ask.ts";
import { parseParams } from "@/modes/acp/protocol/errors.ts";
import { elicitationResponse } from "@/modes/acp/protocol/schema.ts";
import type {
  ProtocolClient,
  ProtocolObject,
  ProtocolVersion,
} from "@/modes/acp/protocol/types.ts";

function questionId(index: number): string {
  return `question_${index + 1}`;
}

function questionSchema(question: GroupQuestion): ProtocolObject {
  const choices = question.options.map((option) => option.label);
  const text = { type: "string", ...(choices.length > 0 ? { enum: choices } : {}) };
  return {
    ...(question.multiSelect ? { type: "array", items: text, minItems: 1 } : text),
    ...(question.header ? { title: question.header } : {}),
    description: question.question,
  };
}

function groupAnswers(
  group: PendingGroup,
  content: Record<string, string | string[]>,
): GroupAnswer[] | null {
  const answers: GroupAnswer[] = [];
  for (const [index, question] of group.questions.entries()) {
    const value = content[questionId(index)];
    const selected = Array.isArray(value) ? value : [value];
    if (
      (question.multiSelect ? !Array.isArray(value) : typeof value !== "string") ||
      selected.length === 0 ||
      selected.some((answer) => typeof answer !== "string" || !answer.trim()) ||
      (question.allowFreeform === false &&
        selected.some((answer) => !question.options.some((option) => option.label === answer)))
    )
      return null;
    answers.push({ question: question.question, answer: selected.join(", ") });
  }
  return answers;
}

export function serveQuestions(options: {
  client: ProtocolClient;
  version: ProtocolVersion;
  sessionId: string;
  available: boolean;
  signal: AbortSignal;
  update: (update: ProtocolObject) => Promise<void>;
}): () => void {
  const { client, version, sessionId, available, signal, update } = options;
  const active = new Map<string, AbortController>();
  const decline = (id: string): void => {
    resolveGroup(id, { declined: true, reason: "cancel" });
  };
  const ask = async (group: PendingGroup, controller: AbortController): Promise<void> => {
    try {
      if (version === 2) await update({ sessionUpdate: "state_update", state: "requires_action" });
      const response = parseParams(
        elicitationResponse,
        await client.request(
          version === 2 ? "elicitation/create" : "session/elicitation",
          {
            sessionId,
            mode: "form",
            message: "Answer the questions to continue.",
            requestedSchema: {
              type: "object",
              properties: Object.fromEntries(
                group.questions.map((question, index) => [
                  questionId(index),
                  questionSchema(question),
                ]),
              ),
              required: group.questions.map((_question, index) => questionId(index)),
            },
          },
          controller.signal,
        ),
      );
      if (controller.signal.aborted) return;
      if (version === 2) await update({ sessionUpdate: "state_update", state: "running" });
      const answers = response.action === "accept" ? groupAnswers(group, response.content) : null;
      if (answers) resolveGroup(group.id, { declined: false, answers });
      else decline(group.id);
    } catch (error) {
      if (controller.signal.aborted) return;
      process.stderr.write(
        `ACP question: ${error instanceof Error ? error.message : "Request failed"}\n`,
      );
      decline(group.id);
    }
  };
  const unsubscribe = subscribe((queue) => {
    const pendingIds = new Set(queue.map((group) => group.id));
    for (const [id, controller] of active) {
      if (pendingIds.has(id)) continue;
      controller.abort();
      active.delete(id);
    }
    for (const group of queue) {
      if (active.has(group.id)) continue;
      if (!available || signal.aborted) {
        decline(group.id);
        continue;
      }
      const controller = new AbortController();
      active.set(group.id, controller);
      void ask(group, controller);
    }
  });
  const cancel = (): void => {
    for (const [id, controller] of active) {
      controller.abort();
      decline(id);
    }
    active.clear();
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  return () => {
    unsubscribe();
    signal.removeEventListener("abort", cancel);
    cancel();
  };
}

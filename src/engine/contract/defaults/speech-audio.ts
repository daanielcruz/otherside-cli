import { type ContentBlock, isSpeechBlock, type Message } from "@/kernel/std/types/message.ts";

/** Whether a request may carry recorded speech at all. */
export interface SpeechRoute {
  /** The model takes audio input, by the provider's own facts. */
  modelListens: boolean;
  /** The request is the main conversation's, not an agent's or an internal one-shot's. */
  mainConversation: boolean;
}

function hasText(content: readonly ContentBlock[]): boolean {
  return content.some((block) => block.type === "text" && block.text.length > 0);
}

/**
 * Recorded speech reaches a model only beside the words it was said with: in the request's
 * latest user message that carries text, on a route that listens. Everywhere else the block
 * is dropped and the text stands, so a later turn, a summary, a title or an agent's request
 * built over the same messages never carries it.
 */
export function admitSpeech(messages: Message[], route: SpeechRoute): Message[] {
  if (!messages.some((message) => message.content.some(isSpeechBlock))) return messages;
  const current =
    route.modelListens && route.mainConversation
      ? messages.findLast((message) => message.role === "user" && hasText(message.content))
      : undefined;
  return messages.map((message) =>
    message === current || !message.content.some(isSpeechBlock)
      ? message
      : { ...message, content: message.content.filter((block) => !isSpeechBlock(block)) },
  );
}

/** Takes recorded speech out of a conversation once the turn that carried it is over. */
export function forgetSpeech(messages: Message[]): void {
  for (const [index, message] of messages.entries()) {
    if (!message.content.some(isSpeechBlock)) continue;
    messages[index] = {
      ...message,
      content: message.content.filter((block) => !isSpeechBlock(block)),
    };
  }
}

import { makeStore } from "@/kernel/std/state/make-store.ts";

/**
 * How long typing into the prompt has to pause before a request that opened on
 * its own (a permission, a question, a panel the app raised) takes the keyboard.
 */
export const TYPING_PAUSE_MS = 1_500;

const typingStore = makeStore<{ typing: boolean }>({ typing: false });
let pauseTimer: ReturnType<typeof setTimeout> | undefined;

function setTyping(typing: boolean): void {
  typingStore.setState((prev) => (prev.typing === typing ? prev : { typing }));
}

/**
 * A key just changed the prompt's text. While the draft holds text and the keys
 * keep coming, requests that open on their own wait, so the next key typed for
 * the prompt can never answer one the person has not read.
 */
export function noteDraftKeystroke(draftIsEmpty: boolean): void {
  clearTimeout(pauseTimer);
  pauseTimer = undefined;
  if (draftIsEmpty) {
    setTyping(false);
    return;
  }
  setTyping(true);
  pauseTimer = setTimeout(() => {
    pauseTimer = undefined;
    setTyping(false);
  }, TYPING_PAUSE_MS);
  pauseTimer.unref?.();
}

/** The person sent the draft or turned to a panel on purpose: nothing is being typed. */
export function endTypingHold(): void {
  noteDraftKeystroke(true);
}

export function isTypingInPrompt(): boolean {
  return typingStore.getState().typing;
}

/** Calls `listener` when typing starts or pauses. */
export function subscribeTypingHold(listener: () => void): () => void {
  return typingStore.subscribe(listener);
}

/**
 * Whether a request that opened on its own may take the keyboard now. One that is
 * already on screen keeps it; a new one waits while someone is typing.
 */
export function mayTakeKeyboard(alreadyShown: boolean): boolean {
  return alreadyShown || !isTypingInPrompt();
}

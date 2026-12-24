import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type {
  CaretPosition,
  StringComponent,
  StringViewContext,
} from "@/terminal-runtime/string-view/component.js";
import type { StringFocusTarget } from "@/terminal-runtime/string-view/focus.js";

/** A question drawn this recently was not there to be read when its keys were typed. */
const UNREAD_QUESTION_MS = 150;

/**
 * The prompt's rows, kept off the screen until the launch's own questions are
 * settled, and the keys typed for it meanwhile. The prompt is mounted beneath
 * whatever asks first, so a question always sits above it; while the gate is
 * shut, a key that reaches the prompt is kept in order instead of edited in, and
 * so is one that reaches a question before that question has been on screen long
 * enough to be read: keys the terminal buffered while the launch was still
 * starting arrive all at once, after the first question is already up. Leaving
 * and suspending stay with the terminal.
 */
export class PromptGate implements StringComponent {
  private context: StringViewContext | undefined;
  private readonly heldKeys: KeyEventData[] = [];
  /** What had the keyboard at the last frame, and since when it was drawn. */
  private drawnFocus: StringFocusTarget | undefined;
  private drawnSince = 0;

  constructor(
    private readonly dock: StringComponent,
    private readonly prompt: StringFocusTarget,
    private opened: boolean,
  ) {}

  /**
   * Whether the key waits for the prompt: the gate is shut and no question has
   * been on screen long enough to be read. A question that has been read gets its
   * own keys; one that is not yet there, or only just drawn, never gets keys typed
   * before it.
   */
  holds(key: KeyEventData): boolean {
    if (this.opened) return false;
    if (key.ctrl && (key.name === "c" || key.name === "d" || key.name === "z")) return false;
    if (this.questionIsReadable()) return false;
    this.heldKeys.push(key);
    return true;
  }

  /** Called for every frame drawn: notes when what has the keyboard first reached the screen. */
  noteFrame(): void {
    const focus = this.context?.currentFocus?.();
    if (focus === this.drawnFocus) return;
    this.drawnFocus = focus;
    this.drawnSince = Date.now();
  }

  private questionIsReadable(): boolean {
    const focus = this.context?.currentFocus?.();
    if (focus === undefined || focus === this.prompt || focus !== this.drawnFocus) return false;
    return Date.now() - this.drawnSince >= UNREAD_QUESTION_MS;
  }

  /** Shows the prompt and hands back, in order, the keys kept for it. */
  open(): readonly KeyEventData[] {
    if (this.opened) return [];
    this.opened = true;
    this.context?.requestRender();
    return this.heldKeys.splice(0);
  }

  mount(context: StringViewContext): void {
    this.context = context;
    this.dock.mount?.(context);
  }

  unmount(): void {
    this.dock.unmount?.();
    this.context = undefined;
  }

  invalidate(): void {
    this.dock.invalidate?.();
  }

  render(width: number): string[] {
    return this.opened ? this.dock.render(width) : [];
  }

  caret(width: number): CaretPosition | null {
    return this.opened ? (this.dock.caret?.(width) ?? null) : null;
  }
}

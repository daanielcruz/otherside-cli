import { getActiveSessionId } from "@/engine/background/tasks/output-files.ts";
import {
  type PromptInputMode,
  promptInputModeOf,
  stripBashPrefix,
  withPromptMode,
} from "@/engine/queue/turn/bash-input.ts";
import type { HistoryScope } from "@/kernel/std/types/history-scope.ts";
import {
  appendPromptHistory,
  loadPromptHistoryAllProjects,
  loadPromptHistoryForCwd,
  loadPromptHistoryForSession,
  MAX_PROMPT_HISTORY_ITEMS,
  MAX_PROMPT_SEARCH_ITEMS,
} from "@/kernel/storage/prompt-history.ts";

/**
 * The prompt's history run: the loaded entries, how many steps back from the draft
 * a walk stands, the draft parked when the walk began, the edits made to entries
 * along the way, and the mode filter that keeps a shell walk among shell entries.
 * Values come back as stored strings (mode prefix included); the prompt applies
 * them to its buffer. Editing never ends a walk — only `leave` does.
 */
export class PromptHistoryRun {
  private history: string[] | null = null;
  private searchCorpus: string[] | null = null;
  private sessionId: string | null = null;
  /** 0 is the draft itself; n is the nth newest entry. */
  private depth = 0;
  private filter: PromptInputMode = "prompt";
  private shown: string | null = null;
  private draft: string | null = null;
  private readonly edits = new Map<number, string>();

  /** `current` reads the buffer as history stores it, to tell a shown entry from an edited one. */
  constructor(private readonly current: () => string) {}

  /** Steps to the older entry, parking `current` as the draft when the walk begins. */
  previous(current: string): string | null {
    this.syncSession();
    if (this.depth === 0) this.setFilter(promptInputModeOf(current));
    const walk = this.walkEntries();
    if (this.depth >= walk.length) return null;
    if (this.depth === 0) {
      this.draft = stripBashPrefix(current).trim().length > 0 ? current : null;
    } else {
      this.edits.set(this.depth, current);
    }
    return this.show(this.depth + 1, walk);
  }

  /** Steps to the newer entry; past the newest, the parked draft comes back. */
  next(current: string): string | null {
    this.syncSession();
    if (this.depth === 0) return null;
    this.edits.set(this.depth, current);
    if (this.depth > 1) return this.show(this.depth - 1, this.walkEntries());
    this.depth = 0;
    this.shown = null;
    const draft = this.draft ?? withPromptMode("", this.filter);
    this.draft = null;
    return draft;
  }

  remember(stored: string): void {
    if (stored.trim().length === 0) return;
    this.history = [...this.entries().filter((entry) => entry !== stored), stored].slice(
      -MAX_PROMPT_HISTORY_ITEMS,
    );
    this.searchCorpus = [...this.searchEntries().filter((entry) => entry !== stored), stored].slice(
      -MAX_PROMPT_SEARCH_ITEMS,
    );
    const sessionId = getActiveSessionId();
    if (sessionId !== null) {
      void appendPromptHistory({ display: stored, cwd: process.cwd(), sessionId });
    }
  }

  /** This project's entries, oldest first — what the arrow-key walk steps through. */
  entries(): string[] {
    this.syncSession();
    this.history ??= loadPromptHistoryForCwd(process.cwd(), this.sessionId ?? undefined);
    return this.history;
  }

  /** The entries a search at this scope scans, oldest first. */
  searchEntries(scope: HistoryScope = "everywhere"): string[] {
    this.syncSession();
    if (scope === "session") {
      return this.sessionId === null ? [] : loadPromptHistoryForSession(this.sessionId);
    }
    if (scope === "project") return this.entries();
    this.searchCorpus ??= loadPromptHistoryAllProjects();
    return this.searchCorpus;
  }

  /** A new session drops both corpora and abandons whatever walk was in progress. */
  private syncSession(): void {
    const sessionId = getActiveSessionId();
    if (sessionId === this.sessionId) return;
    this.sessionId = sessionId;
    this.history = null;
    this.searchCorpus = null;
    this.leave();
  }

  /** Where the shown entry sits; null on the draft and once the entry is edited. */
  position(): { offset: number; total: number } | null {
    if (!this.inRun()) return null;
    return { offset: this.depth, total: this.walkEntries().length };
  }

  /** Whether an entry is on show exactly as it was recalled. */
  inRun(): boolean {
    return this.depth > 0 && this.current() === this.shown;
  }

  /** Whether the walk stands off the draft, the entry edited or not; Down leads back to it. */
  awayFromDraft(): boolean {
    return this.depth > 0;
  }

  leave(): void {
    this.depth = 0;
    this.shown = null;
    this.draft = null;
    this.edits.clear();
  }

  /** Edits are kept per position, so a walk under another filter starts clean. */
  private setFilter(mode: PromptInputMode): void {
    if (mode === this.filter) return;
    this.filter = mode;
    this.edits.clear();
  }

  private walkEntries(): string[] {
    const history = this.entries();
    return this.filter === "bash"
      ? history.filter((entry) => promptInputModeOf(entry) === "bash")
      : history;
  }

  private show(depth: number, walk: string[]): string | null {
    const value = this.edits.get(depth) ?? walk[walk.length - depth];
    if (value === undefined) return null;
    this.depth = depth;
    this.shown = value;
    return value;
  }
}

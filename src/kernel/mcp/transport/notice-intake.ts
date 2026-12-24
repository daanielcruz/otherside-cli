import { PROGRESS_NOTICE } from "@/kernel/mcp/protocol/constants.ts";
import { deliverInboundNotice } from "@/kernel/mcp/protocol/inbound.ts";
import { announcedListChanges, watchesNotice } from "@/kernel/mcp/protocol/list-changes.ts";
import { parseProgressNotice } from "@/kernel/mcp/protocol/parse.ts";
import type { McpServerCapabilities, McpToolProgress } from "@/kernel/mcp/protocol/types.ts";
import type { ServerToolList } from "./tool-list.ts";

type ProgressListener = (progress: McpToolProgress) => void;

/** One call's claim on the progress the server reports under `token`. */
export interface ProgressSubscription {
  token: number;
  stop(): void;
}

/**
 * Where one connection takes in what its server tells it unasked. Every
 * transport passes its notices here, so what is watched does not depend on
 * which one carried it.
 */
export class NoticeIntake {
  private nextProgressToken = 1;
  private readonly progressListeners = new Map<number, ProgressListener>();

  constructor(
    private readonly server: string,
    private readonly toolList: ServerToolList,
    private readonly capabilities: () => McpServerCapabilities | null,
  ) {}

  /**
   * Progress goes to the call it belongs to. A list change the server's
   * capabilities never declared is not news.
   */
  take(notice: { method: string; params?: unknown }): void {
    if (notice.method === PROGRESS_NOTICE) {
      this.takeProgress(notice.params);
      return;
    }
    if (!watchesNotice(notice.method, this.capabilities())) return;
    this.toolList.observe(notice.method);
    deliverInboundNotice({ server: this.server, method: notice.method, params: notice.params });
  }

  /**
   * Takes every list the server says it announces as changed. For when its
   * notices could not reach us for a while, and any of them may have been lost.
   */
  takeMissedChanges(): void {
    for (const method of announcedListChanges(this.capabilities())) this.take({ method });
  }

  /** A token unique on this connection, whose progress reports reach `listener` until stopped. */
  followProgress(listener: ProgressListener): ProgressSubscription {
    const token = this.nextProgressToken++;
    this.progressListeners.set(token, listener);
    return { token, stop: () => this.progressListeners.delete(token) };
  }

  /** Progress for a call that already ended, or that never asked for it, is not news. */
  private takeProgress(params: unknown): void {
    const notice = parseProgressNotice(params);
    if (notice === null || typeof notice.token !== "number") return;
    try {
      this.progressListeners.get(notice.token)?.(notice.progress);
    } catch {
      // A listener throwing must not cost the connection the reader that called it.
    }
  }
}

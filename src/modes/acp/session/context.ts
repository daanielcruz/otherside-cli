import { findModel } from "@/engine/model/catalog.ts";
import type { Session } from "@/engine/session/record/state.ts";
import {
  estimatedMainContext,
  mainContextTokens,
  reportedMainContext,
  stampedMainContext,
} from "@/engine/session/usage/main-context.ts";
import { emptyTokenTotals } from "@/engine/session/usage/provider.ts";
import type { ContextUsageSnapshot } from "@/engine/session/usage/snapshot.ts";
import type { ProtocolObject } from "@/modes/acp/protocol/types.ts";
import type { Broker } from "@/store/app-store/broker.ts";

/**
 * How full a session's context window is, read as the terminal's context chip reads
 * it: from the main thread's requests only, re-estimated after a compaction, and from
 * the transcript's last stamp when the session opens.
 */
export class SessionContext {
  private context: ContextUsageSnapshot;
  private request: ContextUsageSnapshot = emptyTokenTotals();
  private sent: string | null = null;

  constructor(
    private readonly session: Session,
    private readonly broker: Broker,
  ) {
    this.context = this.restored();
  }

  /** A main-thread request started; its usage reports begin from nothing. */
  requestStarted(): void {
    this.request = emptyTokenTotals();
  }

  /** A main-thread request's provider reported usage. */
  reported(report: Partial<ContextUsageSnapshot>): void {
    const { request, context } = reportedMainContext(this.request, report);
    this.request = request;
    if (context) this.context = context;
  }

  /** The conversation was compacted: the reading is its estimate until the next request reports. */
  compacted(): void {
    this.context = estimatedMainContext(this.session.messages, this.broker.read());
  }

  /** The conversation was cut back: the reading is the last request it kept. */
  rewound(): void {
    this.context = this.restored();
  }

  /**
   * The `usage_update` that tells the client the reading, or null while the session's
   * model has no known window or the client already has this reading.
   */
  update(options: { again?: boolean } = {}): ProtocolObject | null {
    const route = this.broker.read();
    const size = findModel(route)?.contextWindow;
    if (!size) return null;
    const used = mainContextTokens(this.context, { ...route, messages: this.session.messages });
    const reading = `${used}/${size}`;
    if (reading === this.sent && !options.again) return null;
    this.sent = reading;
    return { sessionUpdate: "usage_update", used, size };
  }

  private restored(): ContextUsageSnapshot {
    const route = this.broker.read();
    return (
      stampedMainContext(this.session, route) ?? estimatedMainContext(this.session.messages, route)
    );
  }
}

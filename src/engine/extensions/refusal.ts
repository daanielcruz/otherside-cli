export type ExtRefusalReason =
  | "field"
  | "unknown_area"
  | "unknown_row"
  | "unknown_action"
  | "unknown_cursor"
  | "unknown_operation"
  | "needs_directory"
  | "conflict"
  | "policy"
  | "not_available"
  | "not_waiting"
  | "stale"
  | "stale_confirmation"
  | "busy"
  | "too_many_operations"
  | "not_cancellable"
  | "already_submitted";

/** Reasons the request itself was malformed or no longer fits; the rest are refused values. */
const STATE_REASONS: ReadonlySet<ExtRefusalReason> = new Set([
  "stale",
  "stale_confirmation",
  "busy",
  "too_many_operations",
  "not_cancellable",
  "already_submitted",
]);

/**
 * An action the agent will not take, in a sentence a person can act on. `reason` drives the
 * client's control flow; `field` names the form field the sentence is about.
 */
export class ExtRefusal extends Error {
  constructor(
    readonly reason: ExtRefusalReason,
    message: string,
    readonly details: { field?: string; operationId?: string } = {},
  ) {
    super(message);
  }

  /** JSON-RPC: a refused value or unknown target is -32602; a request out of step is -32600. */
  get code(): -32600 | -32602 {
    return STATE_REASONS.has(this.reason) ? -32600 : -32602;
  }

  /** These carry no reason on the wire: the sentence is the whole answer. */
  get data(): Record<string, string> | undefined {
    if (this.reason === "not_cancellable" || this.reason === "already_submitted") return undefined;
    return { reason: this.reason, ...this.details };
  }
}

export function fieldRefusal(field: string, message: string): ExtRefusal {
  return new ExtRefusal("field", message, { field });
}

/** A stored file could not be read or written: the person sees a generic sentence. */
export class ExtStoreFailure extends Error {}

/** Input whose shape is not what its field takes: a malformed request, not a refused value. */
export class ExtInvalidInput extends Error {
  constructor() {
    super("Invalid extension parameters.");
  }
}

import { createHash, randomBytes } from "node:crypto";
import { ExtRefusal } from "./refusal.ts";
import type { ExtConfirmation, ExtInput } from "./types.ts";

const CONFIRMATION_LIFETIME_MS = 5 * 60 * 1000;

/** Everything a confirmation was issued for; a token answers only for the same facts. */
export interface ConfirmationBinding {
  area: string;
  action: string;
  rowId?: string | undefined;
  directory?: string | undefined;
  input?: ExtInput | undefined;
  /** What will run and the state of what it changes, as the agent read them when it asked. */
  subject: unknown;
}

export type ConfirmationContent = Omit<ExtConfirmation, "token" | "expiresAt">;

/** JSON with every object's keys in one order, so equal facts digest equally. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
  );
}

function digest(binding: ConfirmationBinding): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(binding)))
    .digest("hex");
}

export function staleConfirmation(): ExtRefusal {
  return new ExtRefusal(
    "stale_confirmation",
    "This changed since you reviewed it. Review it again.",
  );
}

/**
 * The confirmations one connection was shown. A token is single use, lives five minutes, is
 * kept in memory only and dies with the connection.
 */
export class ConfirmationStore {
  private readonly issued = new Map<string, { digest: string; expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  issue(binding: ConfirmationBinding, content: ConfirmationContent): ExtConfirmation {
    const token = `c_${randomBytes(18).toString("base64url")}`;
    const expiresAt = this.now() + CONFIRMATION_LIFETIME_MS;
    this.issued.set(token, { digest: digest(binding), expiresAt });
    return { token, expiresAt: new Date(expiresAt).toISOString(), ...content };
  }

  /** Spends the token; refused unless it is live and was issued for exactly these facts. */
  redeem(token: string, binding: ConfirmationBinding): void {
    const issued = this.issued.get(token);
    this.issued.delete(token);
    if (!issued || this.now() > issued.expiresAt || issued.digest !== digest(binding))
      throw staleConfirmation();
  }

  clear(): void {
    this.issued.clear();
  }
}

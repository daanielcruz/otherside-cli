import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";

/** The account one piece of quota state belongs to. */
export interface QuotaAccount {
  readonly provider: ProviderId;
  /** The key every quota store files the account's state under. */
  readonly id: string;
  /** What names the account outside this process; empty while its sign-in names none. */
  readonly identity: string;
}

/** Which account signs an attempt; the stream corrects it when it signs. */
export interface RequestSigner {
  account: QuotaAccount;
}

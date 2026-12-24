import { createHash } from "node:crypto";
import { type KeepalivePolicy, systemClock } from "@/engine/transport/http2-keepalive.ts";
import { KeptHttp2Connection } from "@/engine/transport/http2-kept-connection.ts";
import type { GoogleOauthTokens } from "@/kernel/storage/credentials.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/**
 * The voice stream's connection stays open between conversations. While a conversation runs,
 * a connection silent for 30 s is pinged and given up when 10 s pass without an answer; with
 * no conversation for 5 minutes it is closed.
 */
export const VOICE_KEEPALIVE: KeepalivePolicy = {
  pingAfterSilenceMilliseconds: 30 * SECOND,
  pingTimeoutMilliseconds: 10 * SECOND,
  idleCloseMilliseconds: 5 * MINUTE,
};

/** The one connection every voice stream of this process opens on. */
export const VOICE_CONNECTION = new KeptHttp2Connection(VOICE_KEEPALIVE, systemClock, {
  messageCredit: true,
});

/**
 * Names the sign-in a voice connection belongs to without carrying a credential: the same
 * for every access token one sign-in refreshes to, different for another sign-in.
 */
export function signInName(tokens: Pick<GoogleOauthTokens, "refreshToken">): string {
  return createHash("sha256").update(tokens.refreshToken).digest("hex");
}

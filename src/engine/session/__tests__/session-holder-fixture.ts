import { claimSession, releaseSession } from "@/engine/session/registry.ts";

// Holds the session named on the command line until its input closes.
const sessionId = process.argv[2] ?? "";
const claim = claimSession({ sessionId, cwd: process.cwd(), client: "acp", clientName: "holder" });
process.stdout.write(`${claim.claimed ? "claimed" : "refused"}\n`);
for await (const _ of process.stdin) {
}
releaseSession(sessionId);

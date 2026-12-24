import { claimSession, recordSessionSignIns, releaseSession } from "@/engine/session/registry.ts";

// Holds the session named on the command line, fixed to the sign-ins given as JSON, until its input closes.
const sessionId = process.argv[2] ?? "";
const signIns: Record<string, string> = JSON.parse(process.argv[3] ?? "{}");
const claim = claimSession({ sessionId, cwd: process.cwd(), client: "terminal", clientName: null });
recordSessionSignIns(sessionId, signIns);
process.stdout.write(`${claim.claimed ? "claimed" : "refused"}\n`);
for await (const _ of process.stdin) {
}
releaseSession(sessionId);

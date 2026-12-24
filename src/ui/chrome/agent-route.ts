import {
  type SessionSignInDetail,
  sessionSignInDetails,
} from "@/engine/accounts/session-sign-in.ts";
import type { AgentRunRoute } from "@/kernel/std/types/provider-ids.ts";
import { credentialsSnapshot } from "@/kernel/storage/credentials.ts";
import { hasStoredExtraSignIn, isExtraSignInId } from "@/kernel/storage/extra-sign-ins.ts";
import { UNAVAILABLE_SIGN_IN_LABEL } from "@/ui/chrome/sign-in-name.ts";

/** The run owns its account. Neither a session binding nor a model id identifies it. */
export function agentSignInDetail(run: AgentRunRoute | undefined): SessionSignInDetail | null {
  if (!run || !isExtraSignInId(run.signInId)) return null;
  const { provider, signInId } = run;
  const detail = sessionSignInDetails({ [provider]: signInId })[provider];
  if (!detail) return null;
  return detail.number === null && hasStoredExtraSignIn(credentialsSnapshot(), provider, signInId)
    ? { ...detail, label: UNAVAILABLE_SIGN_IN_LABEL }
    : detail;
}

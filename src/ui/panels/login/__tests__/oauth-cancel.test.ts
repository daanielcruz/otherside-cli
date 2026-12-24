import { describe, expect, it, mock } from "bun:test";
import type { OAuthHandle } from "@/engine/contract/login.ts";
import { PROVIDER_LABELS } from "@/kernel/std/types/provider-ids.ts";
import {
  cancelLoginFlow,
  type LoginFlowRef,
  type Phase,
  startOAuthPkce,
} from "@/ui/panels/login/flow.ts";

function pendingFlow(): { handle: OAuthHandle; cancelled: ReturnType<typeof mock> } {
  let reject!: (error: Error) => void;
  const result = new Promise<unknown>((_resolve, fail) => {
    reject = fail;
  });
  const cancelled = mock(() => reject(new Error("Sign-in cancelled")));
  return {
    handle: { url: "https://auth.example.invalid/authorize", result, cancel: cancelled },
    cancelled,
  };
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

describe("login flow cancellation", () => {
  it("cancels a flow returned after the user already left the OAuth screen", async () => {
    let finishBegin!: (handle: OAuthHandle) => void;
    const begin = new Promise<OAuthHandle>((resolve) => {
      finishBegin = resolve;
    });
    const phase = mock((_next: Phase) => {});
    const ref: LoginFlowRef = { current: null, generation: 0 };
    startOAuthPkce({
      provider: { id: "zai", label: PROVIDER_LABELS.zai, signedIn: false, hint: "" },
      begin: () => begin,
      setPhase: phase,
      flowRef: ref,
      validationResolveRef: { current: null },
    });
    cancelLoginFlow(ref);
    const flow = pendingFlow();
    finishBegin(flow.handle);
    await settle();
    expect(flow.cancelled).toHaveBeenCalledTimes(1);
    expect(phase).toHaveBeenCalledTimes(1);
    expect(ref.current).toBeNull();
  });

  it("does not let a cancelled initialization failure replace the API key screen", async () => {
    let failBegin!: (error: Error) => void;
    const begin = new Promise<OAuthHandle>((_resolve, reject) => {
      failBegin = reject;
    });
    const phase = mock((_next: Phase) => {});
    const ref: LoginFlowRef = { current: null, generation: 0 };
    startOAuthPkce({
      provider: { id: "zai", label: PROVIDER_LABELS.zai, signedIn: false, hint: "" },
      begin: () => begin,
      setPhase: phase,
      flowRef: ref,
      validationResolveRef: { current: null },
    });
    cancelLoginFlow(ref);
    failBegin(new Error("Old request failed"));
    await settle();
    expect(phase).toHaveBeenCalledTimes(1);
    expect(ref.current).toBeNull();
  });
});

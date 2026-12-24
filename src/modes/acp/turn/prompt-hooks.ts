import {
  type PromptScreening,
  type ScreeningFingerprint,
  screeningFingerprint,
  screeningStale,
  screenUserPrompt,
} from "@/kernel/hooks/prompt-screening.ts";
import type { ProtocolClient } from "@/modes/acp/protocol/types.ts";
import type { OpenSession } from "@/modes/acp/session/types.ts";

export type ScreenedPrompt = { under: ScreeningFingerprint; decision: PromptScreening };

export class SessionPromptHooks {
  constructor(
    private readonly opened: Pick<OpenSession, "session" | "agent" | "broker">,
    private readonly client: ProtocolClient,
  ) {}

  fingerprint(): ScreeningFingerprint {
    return screeningFingerprint(
      this.opened.agent.deps.config,
      this.opened.broker.read().permissionMode,
    );
  }

  fresh(screened: ScreenedPrompt): boolean {
    return !screeningStale(screened.under, this.fingerprint());
  }

  screen(text: string, messageId?: string): ScreenedPrompt | Promise<ScreenedPrompt> {
    const under = this.fingerprint();
    const decision = screenUserPrompt(this.opened.agent.deps.config, text);
    if (!(decision instanceof Promise)) return { under, decision };
    return this.finish({ under, decision }, text, messageId);
  }

  private async finish(
    pending: { under: ScreeningFingerprint; decision: Promise<PromptScreening> },
    text: string,
    messageId?: string,
  ): Promise<ScreenedPrompt> {
    const screened = { under: pending.under, decision: await pending.decision };
    if (!this.fresh(screened)) return this.screen(text, messageId);
    for (const warning of screened.decision.warnings)
      await this.client.notify("_otherside/session_prompt_warning", {
        sessionId: this.opened.session.id,
        ...(messageId ? { messageId } : {}),
        warning,
      });
    if (!this.fresh(screened)) return this.screen(text, messageId);
    return screened;
  }
}

import {
  type DeviceAuthPending,
  getPendingDeviceAuth,
  oauthLogin,
  subscribeDeviceAuth,
} from "@/backend/shared/oauth.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { panelKey } from "@/ui/chrome/panel-keys.ts";
import { deviceAuthLines, errText, LOGIN_PROVIDERS } from "@/ui/panels/account/data.ts";
import { loginPickPanelLines } from "@/ui/panels/account/login-view.ts";

/** Picking Google or Apple and waiting for the browser to finish the sign-in. */
export class SignInFlow {
  private providerIdx = 0;
  private busy = false;
  private error: string | null = null;
  private deviceAuth: DeviceAuthPending | null = getPendingDeviceAuth();
  private disposed = false;

  constructor(
    private readonly repaint: () => void,
    private readonly onSignedIn: () => void,
  ) {}

  /** Follows the browser approval code; returns the unsubscribe. */
  watchDeviceAuth(): () => void {
    this.deviceAuth = getPendingDeviceAuth();
    return subscribeDeviceAuth(() => {
      this.deviceAuth = getPendingDeviceAuth();
      this.repaint();
    });
  }

  open(): void {
    this.providerIdx = 0;
    this.error = null;
  }

  reset(): void {
    this.error = null;
  }

  dispose(): void {
    this.disposed = true;
  }

  handleKey(key: KeyEventData): void {
    if (this.busy) return;
    if (key.name === "up" || key.name === "down") {
      const step = key.name === "up" ? -1 : 1;
      this.providerIdx =
        (this.providerIdx + step + LOGIN_PROVIDERS.length) % LOGIN_PROVIDERS.length;
      this.repaint();
      return;
    }
    if (panelKey(key) === "confirm") {
      const provider = LOGIN_PROVIDERS[this.providerIdx];
      if (provider) this.signIn(provider.id);
    }
  }

  pickLines(command: string, width: number, contentWidth: number, terminalRows?: number): string[] {
    return loginPickPanelLines(
      {
        providerIdx: this.providerIdx,
        busy: this.busy,
        deviceAuth: this.deviceAuth,
        error: this.error,
      },
      command,
      width,
      contentWidth,
      terminalRows,
    );
  }

  /** The browser approval code, shown on the main view while a sign-in waits on it. */
  pendingLines(contentWidth: number): string[] {
    return this.deviceAuth ? deviceAuthLines(this.deviceAuth, contentWidth) : [];
  }

  private signIn(provider: (typeof LOGIN_PROVIDERS)[number]["id"]): void {
    this.busy = true;
    this.error = null;
    this.repaint();
    void oauthLogin(provider)
      .then(() => {
        if (this.disposed) return;
        this.busy = false;
        this.onSignedIn();
      })
      .catch((err: unknown) => {
        if (this.disposed) return;
        this.busy = false;
        this.error = errText(err);
        this.repaint();
      });
  }
}

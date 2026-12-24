import { beginPair, ensureDevice, type PairHandle, setRemoteEnabled } from "@/backend/index.ts";
import type { PairPhase } from "@/ui/panels/account/data.ts";
import { errText } from "@/ui/panels/account/data.ts";
import { pairBodyLines } from "@/ui/panels/account/pair-view.ts";

/** One pairing attempt at a time: the QR, the comparison code, then the result. */
export class PairFlow {
  private handle: PairHandle | null = null;
  private phase: PairPhase = "awaiting";
  private error: string | null = null;
  private accessRequested = false;
  private matchCode: string | null = null;
  private gen = 0;
  private disposed = false;

  constructor(
    private readonly repaint: () => void,
    private readonly onPaired: () => void,
  ) {}

  start(): void {
    this.cancel();
    const gen = ++this.gen;
    this.phase = "awaiting";
    this.error = null;
    this.accessRequested = false;
    this.matchCode = null;
    this.repaint();

    const current = () => !this.disposed && gen === this.gen;
    void beginPair(ensureDevice())
      .then((handle) => {
        if (!current()) {
          handle.cancel();
          return;
        }
        this.handle = handle;
        this.repaint();
        void handle.accessRequested.then((requested) => {
          if (!current() || !requested) return;
          this.accessRequested = true;
          this.repaint();
        });
        void handle.matchCode.then((code) => {
          if (!current() || !code) return;
          this.matchCode = code;
          this.repaint();
        });
        void handle.awaiting
          .then(() => {
            if (!current()) return;
            setRemoteEnabled(true);
            this.phase = "confirmed";
            this.onPaired();
            this.repaint();
          })
          .catch((err: unknown) => this.fail(gen, err));
      })
      .catch((err: unknown) => this.fail(gen, err));
  }

  cancel(): void {
    this.handle?.cancel();
    this.handle = null;
    this.gen += 1;
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }

  bodyLines(terminalRows: number): string[] {
    return pairBodyLines(
      {
        phase: this.phase,
        error: this.error,
        handle: this.handle,
        accessRequested: this.accessRequested,
        matchCode: this.matchCode,
      },
      terminalRows,
    );
  }

  private fail(gen: number, err: unknown): void {
    if (this.disposed || gen !== this.gen) return;
    this.error = errText(err);
    this.phase = "failed";
    this.repaint();
  }
}

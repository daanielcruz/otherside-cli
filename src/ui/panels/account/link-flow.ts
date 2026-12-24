import { type AccountKeyApprovalHandle, requestAccountKeyApproval } from "@/backend/index.ts";
import { type LinkViewState, linkBodyLines } from "@/ui/panels/account/access-view.ts";
import { errText } from "@/ui/panels/account/data.ts";

/** This signed-in CLI asking the account's key-holding devices for the account key. */
export class LinkFlow {
  private handle: AccountKeyApprovalHandle | null = null;
  private state: LinkViewState = { phase: "starting", code: null, error: null };
  private gen = 0;
  private disposed = false;

  constructor(
    private readonly repaint: () => void,
    private readonly onLinked: () => void,
  ) {}

  get failed(): boolean {
    return this.state.phase === "failed";
  }

  start(): void {
    this.cancel();
    const gen = ++this.gen;
    const current = () => !this.disposed && gen === this.gen;
    this.state = { phase: "starting", code: null, error: null };
    const handle = requestAccountKeyApproval({
      onProgress: (progress) => {
        if (!current()) return;
        this.state =
          progress.stage === "waiting"
            ? { phase: "waiting", code: null, error: null }
            : { phase: "compare", code: progress.code, error: null };
        this.repaint();
      },
    });
    this.handle = handle;
    this.repaint();
    void handle.result
      .then(() => {
        if (!current()) return;
        this.state = { phase: "linked", code: null, error: null };
        this.onLinked();
        this.repaint();
      })
      .catch((err: unknown) => {
        if (!current()) return;
        this.state = { phase: "failed", code: null, error: errText(err) };
        this.repaint();
      });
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

  bodyLines(): string[] {
    return linkBodyLines(this.state);
  }
}

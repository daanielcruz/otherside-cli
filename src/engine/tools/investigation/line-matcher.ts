import { ToolRefusal } from "./scope.ts";

const DEFAULT_TIMEOUT_MS = 5_000;

const WORKER_SOURCE = `
let expression;
self.onmessage = ({ data }) => {
  if (data.pattern !== undefined) {
    expression = new RegExp(data.pattern, data.flags);
    return;
  }
  const lines = data.text.split("\\n");
  const hits = [];
  for (let index = 0; index < lines.length; index++)
    if (expression.test(lines[index])) hits.push(index);
  postMessage(hits);
};
`;

// On a worker thread, so a runaway expression cannot hold the event loop, its cancellation or its time limit.
export class LineMatcher {
  private readonly worker: Worker;
  private readonly url: string;

  constructor(
    pattern: string,
    flags: string,
    private readonly signal: AbortSignal,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {
    try {
      new RegExp(pattern, flags);
    } catch (error) {
      throw new ToolRefusal(
        `Invalid regular expression: ${error instanceof Error ? error.message : pattern}`,
      );
    }
    this.url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "text/javascript" }));
    this.worker = new Worker(this.url);
    this.worker.postMessage({ pattern, flags });
  }

  matchingLines(text: string): Promise<number[]> {
    return new Promise((resolve, reject) => {
      const settle = (): void => {
        clearTimeout(timer);
        this.signal.removeEventListener("abort", abort);
        this.worker.onmessage = null;
      };
      const abort = (): void => {
        settle();
        reject(this.signal.reason);
      };
      const timer = setTimeout(() => {
        settle();
        reject(
          new ToolRefusal(
            `The regular expression ran longer than ${this.timeoutMs} ms on one file; simplify it.`,
          ),
        );
      }, this.timeoutMs);
      if (this.signal.aborted) return abort();
      this.signal.addEventListener("abort", abort, { once: true });
      this.worker.onmessage = (event: MessageEvent<number[]>) => {
        settle();
        resolve(event.data);
      };
      this.worker.postMessage({ text });
    });
  }

  close(): void {
    this.worker.terminate();
    URL.revokeObjectURL(this.url);
  }
}

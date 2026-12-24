import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { lineToRecords } from "@/engine/session/record/index.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

export type Frame = Record<string, unknown>;
const peers: ProtocolPeer[] = [];
const repo = resolve(import.meta.dir, "../../../..");

/**
 * An `otherside acp` child on the fixture provider, driven over stdio by a test.
 * The child runs from the repository unless `processCwd` names another folder.
 */
/** Long enough for a process to start on a machine whose processors are all busy. */
const FRAME_LIMIT_MS = 20_000;

export class ProtocolPeer {
  readonly root: string;
  readonly cwd: string;
  readonly frames: Frame[] = [];
  readonly wireFrames: string[] = [];
  readonly invalidLines: string[] = [];
  readonly logContents: string[] = [];
  readonly providerRequests: Frame[] = [];
  readonly wireRequests: string[] = [];
  private readonly wake = new Set<() => void>();
  private nextId = 0;
  private closed = false;
  readonly child;
  readonly reading: Promise<void>;
  readonly stderr: Promise<string>;

  constructor(
    config: Frame = {},
    environment: Record<string, string | undefined> = {},
    root?: string,
    processCwd = repo,
  ) {
    this.root = root ?? mkdtempSync(join(tmpdir(), "otherside-acp-"));
    this.cwd = join(this.root, "workspace");
    mkdirSync(this.cwd, { recursive: true });
    mkdirSync(join(this.root, "config"), { recursive: true });
    writeFileSync(
      join(this.root, "config/settings.json"),
      JSON.stringify({
        defaultProvider: "xai",
        defaultModel: "acp-test-model",
        defaultMode: "default",
        memoryRecall: false,
        ...config,
      }),
    );
    this.child = Bun.spawn(
      [
        process.execPath,
        "--preload",
        join(import.meta.dir, "provider-fixture.ts"),
        join(repo, "src/main.ts"),
        "acp",
      ],
      {
        cwd: processCwd,
        env: {
          ...process.env,
          OTHERSIDE_PROMPT_CACHE_DIAG: undefined,
          OTHERSIDE_ANTHROPIC_API_KEY: undefined,
          ANTHROPIC_API_KEY: undefined,
          OTHERSIDE_DEEPSEEK_API_KEY: undefined,
          DEEPSEEK_API_KEY: undefined,
          OTHERSIDE_KIMI_API_KEY: undefined,
          KIMI_API_KEY: undefined,
          OTHERSIDE_MINIMAX_API_KEY: undefined,
          MINIMAX_API_KEY: undefined,
          OTHERSIDE_OPENAI_API_KEY: undefined,
          OPENAI_API_KEY: undefined,
          OTHERSIDE_OPENAI_BASE_URL: undefined,
          AWS_BEARER_TOKEN_BEDROCK: undefined,
          AWS_ACCESS_KEY_ID: undefined,
          AWS_SECRET_ACCESS_KEY: undefined,
          AWS_SESSION_TOKEN: undefined,
          AWS_REGION: undefined,
          AWS_DEFAULT_REGION: undefined,
          ...environment,
          HOME: this.root,
          OTHERSIDE_CONFIG_DIR: join(this.root, "config"),
          OTHERSIDE_EPHEMERAL_SESSIONS_DIR: join(this.root, "sessions"),
          OTHERSIDE_DISABLE_CRON: "1",
          NODE_ENV: "test",
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        ipc: (message: unknown) => {
          if (isRecord(message) && message.kind === "provider-request") {
            this.wireRequests.push(JSON.stringify(message));
            this.providerRequests.push(message);
            for (const notify of this.wake) notify();
          }
        },
      },
    );
    this.stderr = new Response(this.child.stderr).text();
    this.reading = this.read();
    peers.push(this);
  }

  private async read(): Promise<void> {
    let carry = "";
    const decoder = new TextDecoder();
    for await (const bytes of this.child.stdout) {
      carry += decoder.decode(bytes, { stream: true });
      const lines = carry.split("\n");
      carry = lines.pop() ?? "";
      for (const line of lines) {
        try {
          const frame: unknown = JSON.parse(line);
          if (!isRecord(frame) || frame.jsonrpc !== "2.0") throw new Error("not JSON-RPC");
          this.wireFrames.push(line);
          this.frames.push(frame);
        } catch {
          this.invalidLines.push(line);
        }
      }
      for (const notify of this.wake) notify();
    }
    if (carry.trim()) this.invalidLines.push(carry);
    for (const notify of this.wake) notify();
  }

  send(frame: Frame): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
  }
  notify(method: string, params: Frame): void {
    this.send({ method, params });
  }
  async request(method: string, params?: Frame): Promise<Frame> {
    const id = ++this.nextId;
    this.send({ id, method, params });
    return this.wait((frame) => frame.id === id);
  }
  async result(method: string, params?: Frame): Promise<Frame> {
    const frame = await this.request(method, params);
    if (!isRecord(frame.result)) throw new Error(JSON.stringify(frame));
    return frame.result;
  }
  async wait(matches: (frame: Frame) => boolean): Promise<Frame> {
    const available = this.frames.find(matches);
    if (available) return available;
    return new Promise((resolveFrame, reject) => {
      const timer = setTimeout(() => {
        this.wake.delete(check);
        reject(
          new Error(
            `Timed out waiting for ACP frame. Received: ${JSON.stringify(this.frames)}; invalid: ${JSON.stringify(this.invalidLines)}`,
          ),
        );
      }, FRAME_LIMIT_MS);
      const check = (): void => {
        const frame = this.frames.find(matches);
        if (!frame) return;
        clearTimeout(timer);
        this.wake.delete(check);
        resolveFrame(frame);
      };
      this.wake.add(check);
      check();
    });
  }
  async initialize(version = 2, capabilities: Frame = {}): Promise<Frame> {
    return this.result("initialize", {
      protocolVersion: version,
      info: { name: "test-client", version: "1" },
      capabilities: version === 2 ? capabilities : {},
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
        ...(version === 1 ? capabilities : {}),
      },
    });
  }
  configure(config: Frame): void {
    const path = join(this.root, "config/settings.json");
    const current: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(current)) throw new Error("Missing fixture configuration");
    writeFileSync(path, JSON.stringify({ ...current, ...config }));
  }
  async session(): Promise<string> {
    const result = await this.result("session/new", { cwd: this.cwd, mcpServers: [] });
    if (typeof result.sessionId !== "string") throw new Error("Missing session id");
    return result.sessionId;
  }
  async prompt(sessionId: string, text: string): Promise<Frame> {
    return this.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  }
  updates(): Frame[] {
    return this.frames.flatMap((frame) =>
      frame.method === "session/update" && isRecord(frame.params) && isRecord(frame.params.update)
        ? [frame.params.update]
        : [],
    );
  }
  toolResult(): Frame {
    const text = this.updates()
      .filter((update) => update.sessionUpdate === "agent_message_chunk")
      .flatMap((update) =>
        isRecord(update.content) && typeof update.content.text === "string"
          ? [update.content.text]
          : [],
      )
      .join("");
    const result: unknown = JSON.parse(text);
    if (!isRecord(result)) throw new Error("Missing tool result");
    return result;
  }
  /** The session's idle update among the frames from `since` on; a later turn passes where it began. */
  async idle(sessionId: string, since = 0): Promise<Frame> {
    const frame = await this.wait(
      (frame) =>
        this.frames.indexOf(frame) >= since &&
        frame.method === "session/update" &&
        isRecord(frame.params) &&
        frame.params.sessionId === sessionId &&
        isRecord(frame.params.update) &&
        frame.params.update.sessionUpdate === "state_update" &&
        frame.params.update.state === "idle",
    );
    if (!isRecord(frame.params) || !isRecord(frame.params.update)) throw new Error("Invalid idle");
    return frame.params.update;
  }
  records(sessionId: string) {
    const root = this.root;
    const path = readdirSync(root, { recursive: true, encoding: "utf8" }).find((path) =>
      path.endsWith(`${sessionId}.jsonl`),
    );
    if (!path) throw new Error("Missing session transcript");
    return readFileSync(join(root, path), "utf8").trim().split("\n").flatMap(lineToRecords);
  }
  metadata(sessionId: string): Frame {
    const meta = this.records(sessionId).findLast((record) => record.type === "session_meta");
    if (!isRecord(meta)) throw new Error("Missing session metadata");
    return meta;
  }
  async close(preserve = false): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill(), 3000);
    await this.child.exited;
    clearTimeout(timer);
    await this.reading;
    for (const file of readdirSync(this.root, { recursive: true, encoding: "utf8" })) {
      if (/\.(log|jsonl)$/.test(file))
        this.logContents.push(readFileSync(join(this.root, file), "utf8"));
    }
    const evidence = process.env.OTHERSIDE_ACP_ACTIVITY_EVIDENCE;
    if (evidence)
      writeFileSync(
        join(evidence, `frames-${basename(this.root)}.json`),
        JSON.stringify({ frames: this.frames, stderr: await this.stderr }),
      );
    const turnEvidence = process.env.OTHERSIDE_ACP_TURN_EVIDENCE;
    if (turnEvidence)
      writeFileSync(
        join(turnEvidence, `turn-${basename(this.root)}-${this.child.pid}.json`),
        JSON.stringify({
          frames: this.wireFrames.map((line) => JSON.parse(line)),
          requests: this.wireRequests.map((line) => JSON.parse(line)),
          transcripts: this.logContents,
          stderr: await this.stderr,
        }),
      );
    if (!preserve) removeScratch(this.root);
  }
}

/** Closes every peer a test opened. */
export async function closeProtocolPeers(): Promise<void> {
  for (const peer of peers.splice(0)) await peer.close();
}

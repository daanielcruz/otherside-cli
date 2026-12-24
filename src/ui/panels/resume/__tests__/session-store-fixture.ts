import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionRecord } from "@/engine/session/record/schema.ts";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { SessionChain } from "@/engine/session/record/state.ts";
import { projectSlug } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { createResumePanel, type ResumePanelProps } from "../string-view.ts";

export const WIDTH = 100;

export function fixtureSessionId(index: number): string {
  return `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`;
}

/** A disposable session store for the current directory, set as this process's config root. */
export class SessionStoreFixture {
  readonly configDir = mkdtempSync(join(tmpdir(), "otherside-resume-store-"));
  readonly projectDir = join(this.configDir, "projects", projectSlug(process.cwd()));
  private readonly previous = {
    config: process.env.OTHERSIDE_CONFIG_DIR,
    ephemeral: process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR,
  };
  private readonly panels: StringViewPanel[] = [];
  private readonly holders: ReturnType<typeof Bun.spawn>[] = [];

  constructor() {
    process.env.OTHERSIDE_CONFIG_DIR = this.configDir;
    process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = join(this.configDir, "ephemeral-sessions");
    mkdirSync(this.projectDir, { recursive: true });
  }

  /** Writes a session whose user asked `question`, plus any raw lines after it. */
  writeSession(id: string, question: string, lines: string[] = []): string {
    const chain = new SessionChain();
    const stamp = { sessionId: id, cwd: process.cwd() };
    const records: SessionRecord[] = [
      { type: "user_message", ts: "2027-01-02T03:04:05.000Z", content: question },
      { type: "assistant_message", ts: "2027-01-02T03:04:06.000Z", content: "Fixture answer" },
    ];
    const path = join(this.projectDir, `${id}.jsonl`);
    writeFileSync(
      path,
      `${[...records.map((record) => serializeRecord(record, chain, stamp)), ...lines].join("\n")}\n`,
    );
    return path;
  }

  /** A second process that holds `sessionId` open until the fixture closes. */
  async holdElsewhere(sessionId: string): Promise<number> {
    const holder = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "../../../../engine/session/__tests__/session-holder-fixture.ts"),
        sessionId,
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: process.env },
    );
    this.holders.push(holder);
    const reader = holder.stdout.getReader();
    const { value } = await reader.read();
    reader.releaseLock();
    if (new TextDecoder().decode(value).trim() !== "claimed") throw new Error("Holder refused");
    return holder.pid;
  }

  mount(props: ResumePanelProps = {}): MountedPanel {
    const renders = new Set<() => void>();
    const panel = createResumePanel(() => {}, props);
    panel.mount?.({
      requestRender: () => {
        for (const render of renders) render();
      },
      pushFocus() {},
      popFocus() {},
      terminalRows: () => 40,
    });
    this.panels.push(panel);
    return new MountedPanel(panel, renders);
  }

  async close(): Promise<void> {
    for (const panel of this.panels) panel.unmount?.();
    for (const holder of this.holders) {
      holder.kill();
      await holder.exited;
    }
    restore("OTHERSIDE_CONFIG_DIR", this.previous.config);
    restore("OTHERSIDE_EPHEMERAL_SESSIONS_DIR", this.previous.ephemeral);
    removeScratch(this.configDir);
  }
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

type PanelKey = Parameters<NonNullable<StringViewPanel["handleKey"]>>[0];

export class MountedPanel {
  constructor(
    private readonly panel: StringViewPanel,
    private readonly renders: Set<() => void>,
  ) {}

  rows(width = WIDTH): string[] {
    return this.panel.render(width).map(stripAnsi);
  }

  text(): string {
    return this.rows().join("\n");
  }

  press(name: string, overrides: Partial<PanelKey> = {}): void {
    this.panel.handleKey?.({ name, ctrl: false, meta: false, ...overrides } as PanelKey);
  }

  /** Resolves once a render shows what `shows` looks for. */
  until(shows: (text: string) => boolean): Promise<string> {
    return new Promise((resolve) => {
      const check = (): void => {
        const text = this.text();
        if (!shows(text)) return;
        this.renders.delete(check);
        resolve(text);
      };
      this.renders.add(check);
      check();
    });
  }
}

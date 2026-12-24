import type { Subprocess } from "bun";
import { stopProcessGroup } from "@/kernel/std/proc/process-groups/index.ts";
import { spawnOwnedProcess } from "@/kernel/std/proc/process-groups/spawn.ts";
import { getSessionSuffix } from "./macos.ts";

export interface SandboxViolation {
  line: string;
  command?: string;
  encodedCommand?: string;
  timestamp: Date;
}

const CMD_EXTRACT_RE = /CMD64_(.+?)_END/;
const SANDBOX_EXTRACT_RE = /Sandbox:\s+(.+)$/;

const NOISE_SUBSTRINGS = [
  "mDNSResponder",
  "mach-lookup com.apple.diagnosticd",
  "mach-lookup com.apple.analyticsd",
];

// A shell asks for the free disk space as it starts, whatever it is about to run,
// and works without the answer. The same refusal to any other program is reported.
const SHELL_STARTUP_NOISE_RE = /^(?:zsh|bash|sh)\(\d+\) deny\(\d+\) system-info vfs\.disk-space$/;

const violationsByLogTag = new Map<string, SandboxViolation[]>();
let monitorProcess: Subprocess<"ignore", "pipe", "ignore"> | null = null;
let monitorStarted = false;
let ignoreViolations: Record<string, string[]> | undefined;

function shouldIgnore(violationDetails: string, command: string | undefined): boolean {
  if (!ignoreViolations) return false;
  const wildcardPaths = ignoreViolations["*"] ?? [];
  for (const path of wildcardPaths) {
    if (violationDetails.includes(path)) return true;
  }
  if (!command) return false;
  for (const [pattern, paths] of Object.entries(ignoreViolations)) {
    if (pattern === "*") continue;
    if (!command.includes(pattern)) continue;
    for (const path of paths) {
      if (violationDetails.includes(path)) return true;
    }
  }
  return false;
}

export function __setIgnoreViolationsForTests(map: Record<string, string[]> | undefined): void {
  ignoreViolations = map;
}

export function __clearViolationsForTests(): void {
  violationsByLogTag.clear();
}

export function handleStreamLine(buffer: string): void {
  const lines = buffer.split("\n");
  let violationLine: string | undefined;
  let commandLine: string | undefined;
  let logTagLine: string | undefined;
  for (const line of lines) {
    if (line.includes("Sandbox:") && line.includes("deny")) violationLine = line;
    if (line.startsWith("CMD64_")) commandLine = line;
    const tagMatch = line.match(/CMD64_[A-Za-z0-9+/=]+_END__[a-z0-9]+_SBX/);
    if (tagMatch) logTagLine = tagMatch[0];
  }
  if (!violationLine) return;
  const sandboxMatch = violationLine.match(SANDBOX_EXTRACT_RE);
  const violationDetails = sandboxMatch?.[1];
  if (!violationDetails) return;
  for (const noise of NOISE_SUBSTRINGS) {
    if (violationDetails.includes(noise)) return;
  }
  if (SHELL_STARTUP_NOISE_RE.test(violationDetails.trim())) return;
  let command: string | undefined;
  let encodedCommand: string | undefined;
  if (commandLine) {
    const cmdMatch = commandLine.match(CMD_EXTRACT_RE);
    encodedCommand = cmdMatch?.[1];
    if (encodedCommand) {
      try {
        command = Buffer.from(encodedCommand, "base64").toString("utf8");
      } catch {}
    }
  }
  if (shouldIgnore(violationDetails, command)) return;
  const violation: SandboxViolation = {
    line: violationDetails,
    timestamp: new Date(),
    ...(command ? { command } : {}),
    ...(encodedCommand ? { encodedCommand } : {}),
  };
  if (logTagLine) {
    const list = violationsByLogTag.get(logTagLine) ?? [];
    list.push(violation);
    violationsByLogTag.set(logTagLine, list);
  }
}

export function startSandboxMonitor(opts?: { ignoreViolations?: Record<string, string[]> }): void {
  if (monitorStarted) return;
  if (process.platform !== "darwin") return;
  monitorStarted = true;
  ignoreViolations = opts?.ignoreViolations;
  const suffix = getSessionSuffix();
  let child: Subprocess<"ignore", "pipe", "ignore">;
  try {
    // An owned group: the session's end, the shutdown sweep and the next start
    // after a crash all stop it, so the stream never outlives the runtime.
    child = spawnOwnedProcess(
      [
        "/usr/bin/log",
        "stream",
        "--predicate",
        `(eventMessage ENDSWITH "${suffix}")`,
        "--style",
        "compact",
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
      { kind: "service" },
    );
  } catch {
    monitorStarted = false;
    return;
  }
  monitorProcess = child;
  void readMonitorStream(child.stdout);
  void child.exited.then(() => {
    if (monitorProcess !== child) return;
    monitorStarted = false;
    monitorProcess = null;
  });
}

async function readMonitorStream(stream: ReadableStream<Uint8Array>): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      const lastNewline = buffer.lastIndexOf("\n");
      if (lastNewline === -1) continue;
      handleStreamLine(buffer.slice(0, lastNewline));
      buffer = buffer.slice(lastNewline + 1);
    }
  } catch {
    // The stream ends with its process; the exit handler resets the monitor.
  }
}

export function takeViolationsForLogTag(logTag: string): SandboxViolation[] {
  const list = violationsByLogTag.get(logTag) ?? [];
  violationsByLogTag.delete(logTag);
  return list;
}

export function stopSandboxMonitor(): void {
  if (monitorProcess) void stopProcessGroup(monitorProcess.pid);
  monitorProcess = null;
  monitorStarted = false;
  violationsByLogTag.clear();
}

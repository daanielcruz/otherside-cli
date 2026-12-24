import { runProcessSafely } from "@/kernel/std/proc/run-process.ts";

export async function isAppleTerminalBellDisabled(run = runProcessSafely): Promise<boolean> {
  try {
    const profile = await run("osascript", [
      "-e",
      'tell application "Terminal" to name of current settings of front window',
    ]);
    const name = profile.stdout.trim();
    if (!name) return false;
    const settings = await run("defaults", ["export", "com.apple.Terminal", "-"]);
    if (settings.code !== 0) return false;
    const converted = await run("plutil", ["-convert", "json", "-o", "-", "-"], {
      input: settings.stdout,
    });
    if (converted.code !== 0) return false;
    const parsed: unknown = JSON.parse(converted.stdout);
    if (!isObject(parsed)) return false;
    const windows = parsed["Window Settings"];
    if (!isObject(windows)) return false;
    const current = windows[name];
    return isObject(current) && current.Bell === false;
  } catch {
    return false;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

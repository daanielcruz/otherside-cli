import {
  CLAUDE_CODE_VERSION,
  STAINLESS_LANG,
  STAINLESS_PACKAGE_VERSION,
  STAINLESS_RUNTIME,
  STAINLESS_RUNTIME_VERSION,
} from "@/engine/contract/wire-version.ts";
import { getRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";

export const ANTHROPIC_VERSION = "2023-06-01";

const STAINLESS_TIMEOUT = "600";

/** The launch surface named on the wire: a `--print` run is `sdk-cli`, everything else `cli`. */
export type WireEntrypoint = "cli" | "sdk-cli";

export function launchEntrypoint(): WireEntrypoint {
  return getRuntimeKind() === "print" ? "sdk-cli" : "cli";
}

export function cliUserAgent(entrypoint: WireEntrypoint): string {
  return `claude-cli/${CLAUDE_CODE_VERSION} (external, ${entrypoint})`;
}

function stainlessArch(): string {
  switch (process.arch) {
    case "arm64":
      return "arm64";
    case "x64":
      return "x64";
    case "ia32":
      return "ia32";
    default:
      return process.arch;
  }
}

function stainlessOs(): string {
  switch (process.platform) {
    case "darwin":
      return "MacOS";
    case "linux":
      return "Linux";
    case "win32":
      return "Windows";
    case "freebsd":
      return "FreeBSD";
    case "openbsd":
      return "OpenBSD";
    default:
      return process.platform;
  }
}

/** The SDK runtime headers every Messages request carries, in wire order. */
export function stainlessHeaders(): Record<string, string> {
  return {
    "X-Stainless-Lang": STAINLESS_LANG,
    "X-Stainless-Package-Version": STAINLESS_PACKAGE_VERSION,
    "X-Stainless-Runtime": STAINLESS_RUNTIME,
    "X-Stainless-Runtime-Version": STAINLESS_RUNTIME_VERSION,
    "X-Stainless-Timeout": STAINLESS_TIMEOUT,
    "X-Stainless-Retry-Count": "0",
    "X-Stainless-Arch": stainlessArch(),
    "X-Stainless-OS": stainlessOs(),
  };
}

import { OTHERSIDE_VERSION } from "@/boot/version.ts";

/**
 * The User-Agent a request carries when otherside speaks a public API as
 * itself rather than as another client: this build's real version and host.
 */
export function othersideUserAgent(): string {
  return `otherside-cli/${OTHERSIDE_VERSION} (${process.platform}; ${process.arch})`;
}

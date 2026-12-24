import { pathToFileURL } from "node:url";
import {
  OSC,
  oscWithStringTerminator,
} from "@/terminal-runtime/terminal/operating-system-command.js";

const LABEL_SEQUENCES = /\x1b\[[0-9;:]*m|[\x00-\x1f\x7f]/g;

function sanitizeLabel(value: string): string {
  return value.replace(LABEL_SEQUENCES, (sequence) => (sequence.length > 1 ? sequence : ""));
}

export function fileUrlForPath(path: string): string | null {
  try {
    return pathToFileURL(path).href;
  } catch {
    return null;
  }
}

export function osc8FileLink(options: { path: string; label: string }): string {
  const url = fileUrlForPath(options.path);
  if (url === null) return sanitizeLabel(options.label);
  return osc8Link(url, options.label);
}

export function osc8UrlLink(options: { url: string; label: string }): string {
  return osc8Link(options.url, options.label);
}

function osc8Link(url: string, label: string): string {
  const open = oscWithStringTerminator(OSC.HYPERLINK, "", url);
  const close = oscWithStringTerminator(OSC.HYPERLINK, "", "");
  return open + sanitizeLabel(label) + close;
}

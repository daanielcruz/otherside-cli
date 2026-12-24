/** Model identity excludes deployment prefixes, release dates and context-window tags. */
export function modelHookIdentity(model: string): string {
  const name = model
    .toLowerCase()
    .replace(/\[1m\]$/i, "")
    .replace(/-\d{8}(?=$|[-@:])/, "");
  const modern = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[.-](\d+))?/.exec(name);
  if (modern) {
    const family = modern[1];
    const major = modern[2];
    const minor =
      modern[3] ?? ((family === "opus" || family === "sonnet") && major === "4" ? "0" : undefined);
    return `claude-${family}-${major}${minor === undefined ? "" : `-${minor}`}`;
  }
  const legacy = /claude-3(?:-[57])?-(?:opus|sonnet|haiku)/.exec(name);
  return legacy?.[0] ?? name.replace(/-\d{8}$/, "");
}

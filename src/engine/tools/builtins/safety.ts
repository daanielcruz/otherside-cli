const SEARCH_OR_READ_PATTERNS: RegExp[] = [
  /^(find|grep|rg|ag|fd|fdfind)\b/,
  /^ls\b/,
  /^(cat|head|tail|wc|nl|less|more)\b/,
];

function trimmedHead(command: string): string {
  return command
    .trim()
    .replace(/^[A-Z_]+=\S+\s+/, "")
    .replace(/^timeout\s+\S+\s+/, "");
}

export function isReadOrSearchCommand(command: string): boolean {
  const head = trimmedHead(command);
  if (head.includes("&&") || head.includes(";") || head.includes("|")) return false;
  return SEARCH_OR_READ_PATTERNS.some((re) => re.test(head));
}

export function countNonEmptyLines(s: string): number {
  if (!s) return 0;
  let count = 0;
  for (const line of s.split("\n")) {
    if (line.length > 0) count++;
  }
  return count;
}

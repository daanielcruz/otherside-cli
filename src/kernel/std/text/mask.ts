/** Keeps the first and last four characters of a secret long enough to recognize it by. */
export function maskSecret(value: string): string {
  if (value.length === 0) return "";
  if (value.length <= 8) return "*".repeat(value.length);
  return `${value.slice(0, 4)}${"*".repeat(Math.max(4, value.length - 8))}${value.slice(-4)}`;
}

export function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return maskSecret(email);
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const head = local.slice(0, Math.min(2, local.length));
  const stars = "*".repeat(Math.max(1, Math.min(4, local.length - head.length)));
  return `${head}${stars}@${domain}`;
}

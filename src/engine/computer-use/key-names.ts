// Key names a model or service may use, spelled the way the helper names the same keys.
const KEY_NAMES: Readonly<Record<string, string>> = {
  enter: "return",
  backspace: "delete",
  esc: "escape",
  option: "alt",
  control: "ctrl",
  command: "cmd",
};

/** A key or shortcut with every part spelled as the helper names it. */
export function helperKey(key: string): string {
  return key
    .toLowerCase()
    .split("+")
    .map((part) => KEY_NAMES[part] ?? part)
    .join("+");
}

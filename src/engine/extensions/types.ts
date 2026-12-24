/** Where a managed thing comes from; the area's declaration says which of these it has. */
export type ExtScope = "user" | "project" | "local" | "plugin" | "managed" | "builtin";

export interface ExtScopeDeclaration {
  id: ExtScope;
  label: string;
  description: string;
  /** Listed and written only when the request gives a directory. */
  needsDirectory: boolean;
  /** Something can be added to it from here. */
  writable: boolean;
}

export interface ExtAreaDeclaration {
  id: string;
  label: string;
  description: string;
  /** Tabs, the first being the default. */
  views: Array<{ id: string; label: string }>;
  scopes: ExtScopeDeclaration[];
  search: boolean;
}

/**
 * `none` reads or opens; `change` alters stored configuration without letting anything new run;
 * `execute` lets code run that did not before, or widens what the agent may do unasked.
 */
export type ExtEffect = "none" | "change" | "execute";

export interface ExtAction {
  id: string;
  label: string;
  effect: ExtEffect;
  tone?: "primary" | "danger";
  /** Shown but not invokable, for this reason. */
  disabled?: string;
}

export type ExtTone = "ok" | "off" | "busy" | "attention" | "error" | "blocked";

export interface ExtRow {
  id: string;
  kind: string;
  title: string;
  description?: string;
  group: string;
  source: { scope: ExtScope; label: string; location?: string };
  state: { tone: ExtTone; label: string; detail?: string };
  tags?: string[];
  actions: ExtAction[];
  hasDetail: boolean;
}

export interface ExtNotice {
  tone: "attention" | "error" | "blocked";
  text: string;
  action?: ExtAction;
  /** The rows the notice is about, by id; each carries its own actions. */
  rows?: string[];
}

export interface ExtList {
  groups: Array<{ id: string; label: string; description?: string }>;
  rows: ExtRow[];
  actions: ExtAction[];
  notices: ExtNotice[];
  empty?: { title: string; text: string };
}

export interface ExtDetail {
  row: ExtRow;
  detail: ({ kind: string } & Record<string, unknown>) | null;
  sections: Array<{
    title: string;
    lines?: Array<{ label: string; value: string }>;
    rows?: ExtRow[];
    text?: string;
  }>;
}

export type ExtFieldKind = "text" | "secret" | "multiline" | "choice" | "toggle" | "list" | "pairs";

/** A stored pair shown by name only: its value never leaves the agent. */
export interface ExtStoredPair {
  key: string;
  stored: true;
  references?: string[];
}

export interface ExtField {
  id: string;
  label: string;
  kind: ExtFieldKind;
  optional: boolean;
  help?: string;
  placeholder?: string;
  options?: ReadonlyArray<{ value: string; label: string; description?: string }>;
  secretValues?: boolean;
  visibleWhen?: { field: string; equals: string | boolean | readonly string[] };
  default?: string | boolean | string[] | ExtStoredPair[];
}

export interface ExtForm {
  title: string;
  description?: string;
  submitLabel: string;
  fields: ExtField[];
  revision?: string;
}

export type ExtPairValue = { key: string; value: string } | { key: string; keep: true };
export type ExtFieldValue = string | boolean | string[] | ExtPairValue[];
export type ExtInput = Record<string, ExtFieldValue>;

export interface ExtRun {
  kind: "command" | "address" | "hook" | "rule" | "files" | "plugin";
  label: string;
  text: string;
}

export interface ExtConfirmation {
  token: string;
  expiresAt: string;
  title: string;
  effect: "change" | "execute";
  summary: string;
  runs: ExtRun[];
  warnings: string[];
  confirmLabel: string;
  danger: boolean;
}

export type ExtOperationStatus =
  | "running"
  | "waiting"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "expired";

export interface ExtOperation {
  id: string;
  area: string;
  action: string;
  /** The one row the operation works on, when it works on exactly one. */
  rowId?: string;
  /** Every row the operation works on, one or many. */
  rowIds?: string[];
  directory?: string;
  title: string;
  status: ExtOperationStatus;
  step?: string;
  progress?: { done: number; total: number };
  cancellable: boolean;
  /** Present exactly while `status` is `waiting`: what the person is to do. */
  wait?: { kind: "browser"; url: string; supportsPaste: boolean; userCode?: string };
  message?: string;
  error?: { message: string; detail?: string };
  reload: boolean;
}

export type ExtActionReply =
  | {
      outcome: "done";
      message?: string;
      rowId?: string;
      open?: { path: string; kind: "file" | "directory" };
      /** The list or row to move to next. */
      show?: { area: string; view?: string; query?: string; id?: string };
      reload: boolean;
    }
  | { outcome: "input"; form: ExtForm }
  | { outcome: "confirm"; confirmation: ExtConfirmation }
  | { outcome: "started"; operation: ExtOperation };

/** What every action request carries; the agent keeps nothing between steps but a token. */
export interface ExtActionRequest {
  area: string;
  action: string;
  id?: string | undefined;
  directory?: string | undefined;
  view?: string | undefined;
  input?: ExtInput | undefined;
  confirm?: string | undefined;
}

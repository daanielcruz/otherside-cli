import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import type {
  ConfirmationBinding,
  ConfirmationContent,
  ConfirmationStore,
} from "@/engine/extensions/confirmations.ts";
import { choiceField } from "@/engine/extensions/fields.ts";
import {
  OperationFailure,
  type OperationProgress,
  type OperationStore,
} from "@/engine/extensions/operations.ts";
import { ExtRefusal, ExtStoreFailure, fieldRefusal } from "@/engine/extensions/refusal.ts";
import type {
  ExtActionReply,
  ExtActionRequest,
  ExtDetail,
  ExtList,
} from "@/engine/extensions/types.ts";
import {
  addMcpEntries,
  admitMcpEntries,
  admitMcpReplacement,
  approveProjectMcpServer,
  disableMcpServer,
  enableMcpServer,
  forgetOrphanedSignIns,
  loadMcpServerStates,
  McpConfigRefusal,
  mcpConfigPath,
  rejectProjectMcpServer,
  removeMcpEntry,
  replaceMcpEntry,
  resetProjectMcpChoices,
} from "@/kernel/mcp/config.ts";
import { projectChoicesResetReport } from "@/kernel/mcp/display.ts";
import { patchOAuthRecord } from "@/kernel/mcp/oauth/token-store.ts";
import type { McpServerConfig } from "@/kernel/mcp/protocol/types.ts";
import { displayMcpServerName } from "@/kernel/mcp/protocol/wire-name.ts";
import { expandServerEnvironment } from "@/kernel/mcp/server-config.ts";
import { isManagedPermissionRulesOnly, loadRules } from "@/kernel/permissions/persist.ts";
import {
  addPermissionRule,
  RuleFileRefusal,
  type RuleFileScope,
  removePermissionRule,
  ruleFilePath,
} from "@/kernel/permissions/rule-file.ts";
import {
  addForm,
  addPlan,
  MCP_ADD_ACTIONS,
  type McpAddAction,
  type McpAddPlan,
  type McpCommandParser,
} from "./add.ts";
import { checkAllSentence, checkSentence, McpServerCheck } from "./check.ts";
import { McpCheckBook, type McpCheckResult } from "./checks.ts";
import {
  addConfirmation,
  editConfirmation,
  removeConfirmation,
  resetConfirmation,
  useConfirmation,
} from "./confirm.ts";
import { MCP_AREA, MCP_AREA_DECLARATION } from "./declaration.ts";
import { mcpDetail } from "./detail.ts";
import { editForm, editPlan } from "./edit.ts";
import {
  MCP_ROW_ACTIONS,
  type McpRowContext,
  mcpCondition,
  mcpList,
  mcpRowActions,
  unreadableFileAction,
} from "./rows.ts";
import {
  type McpServerEntry,
  type McpServerInventory,
  opaqueId,
  readMcpInventory,
  userOnlyDirectory,
} from "./servers.ts";
import {
  signedOutChallenge,
  signInConfirmation,
  signInToServer,
  signOutConfirmation,
  signOutOfServer,
  signsInWithOAuth,
} from "./sign-in.ts";
import {
  MCP_TOOL_ACTIONS,
  type McpToolView,
  mcpToolViews,
  toolOffForm,
  toolOnBlockedBy,
  toolOnConfirmation,
  toolScopeField,
} from "./tools.ts";

/** What the area needs from its connection. */
export interface McpAreaHost {
  readonly confirmations: ConfirmationStore;
  readonly operations: OperationStore;
  readonly parseCommand: McpCommandParser;
  /** The lists of this area for `directory` (every directory when absent) may have changed. */
  changed(directory: string | undefined): void;
  now(): number;
}

/** An action's reply, and the work it starts once the reply is on its way. */
export interface McpActionOutcome {
  reply: ExtActionReply;
  afterReply?: () => void;
}

export type McpActionRequest = Omit<ExtActionRequest, "directory" | "area">;

interface CheckTarget {
  rowId: string;
  name: string;
  runtime: McpServerConfig;
}

const NOT_OFFERED = "This action is not offered here.";

function fileState(path: string | undefined): string {
  if (path === undefined) return "";
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return "missing";
  }
}

function definitionState(config: McpServerConfig | null): string {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

/** The terminal's refusals of a change to MCP configuration, as the wire carries them. */
function refusalOf(error: unknown, plan: Pick<McpAddPlan, "nameField" | "definitionField">): never {
  if (!(error instanceof McpConfigRefusal)) throw error;
  if (error.kind === "unreadable") throw new ExtStoreFailure(error.message);
  if (error.kind === "policy") throw new ExtRefusal("policy", error.message);
  if (error.kind === "conflict")
    throw new ExtRefusal("conflict", error.message, { field: plan.nameField });
  throw fieldRefusal(error.kind === "name" ? plan.nameField : plan.definitionField, error.message);
}

const ROW_ACTION_LABELS: ReadonlyMap<string, string> = new Map(
  [
    MCP_ROW_ACTIONS.approve,
    MCP_ROW_ACTIONS.reject,
    MCP_ROW_ACTIONS.enable,
    MCP_ROW_ACTIONS.disable,
    MCP_ROW_ACTIONS.check,
    MCP_ROW_ACTIONS.signIn,
    MCP_ROW_ACTIONS.signOut,
    MCP_ROW_ACTIONS.edit,
    MCP_ROW_ACTIONS.remove,
    MCP_ROW_ACTIONS.openFile,
  ].map((action) => [action.id, action.label]),
);

/** The MCP servers area for one connection: what it lists, the checks it made, what it changes. */
export class McpArea {
  readonly declaration = MCP_AREA_DECLARATION;
  private readonly checks = new McpCheckBook();
  /** Rows a check still running has already finished with: they show their result, not "Connecting…". */
  private readonly landed = new Set<string>();

  constructor(private readonly host: McpAreaHost) {}

  private context(directory: string | undefined): McpRowContext {
    return {
      ...(directory !== undefined ? { directory } : {}),
      checks: this.checks,
      busy: (rowId) =>
        this.host.operations.activeFor(rowId) !== undefined && !this.landed.has(rowId),
    };
  }

  async list(directory: string | undefined): Promise<ExtList> {
    return mcpList(await readMcpInventory(directory), this.context(directory));
  }

  async detail(directory: string | undefined, id: string): Promise<ExtDetail> {
    const entry = this.entry(await readMcpInventory(directory), id);
    return mcpDetail(entry, this.context(directory), await this.toolViews(entry, directory));
  }

  /** The tools this connection's last check of the server listed, with what keeps each off. */
  private async toolViews(
    entry: McpServerEntry,
    directory: string | undefined,
  ): Promise<McpToolView[] | undefined> {
    const last = entry.runtime ? this.checks.last(entry.id, entry.runtime) : undefined;
    if (last?.result.kind !== "connected" || last.result.toolsError) return undefined;
    const rules = await loadRules(directory);
    return mcpToolViews(entry.name, entry.id, last.result.tools, rules, directory);
  }

  /** The tool a child row stands for, among the tools this connection's checks listed. */
  private async tool(
    directory: string | undefined,
    id: string,
  ): Promise<{ entry: McpServerEntry; view: McpToolView }> {
    for (const entry of (await readMcpInventory(directory)).entries) {
      const views = await this.toolViews(entry, directory);
      const view = views?.find((candidate) => candidate.rowId === id);
      if (view) return { entry, view };
    }
    throw new ExtRefusal("unknown_row", "That item is no longer there.");
  }

  private entry(inventory: McpServerInventory, id: string): McpServerEntry {
    const entry = inventory.entries.find((item) => item.id === id);
    if (!entry) throw new ExtRefusal("unknown_row", "That item is no longer there.");
    return entry;
  }

  async action(
    request: McpActionRequest,
    directory: string | undefined,
  ): Promise<McpActionOutcome> {
    if (request.id === undefined) return this.listAction(request, directory);
    if (request.action === MCP_TOOL_ACTIONS.off.id || request.action === MCP_TOOL_ACTIONS.on.id)
      return this.toolAction(request, request.id, directory);
    const label = ROW_ACTION_LABELS.get(request.action);
    if (!label) throw new ExtRefusal("unknown_action", NOT_OFFERED);
    const entry = this.entry(await readMcpInventory(directory), request.id);
    const condition = mcpCondition(entry, this.context(directory));
    const offered = mcpRowActions(entry, condition, directory).find(
      (action) => action.id === request.action,
    );
    if (condition === "blocked" && request.action !== "open_file")
      throw new ExtRefusal("policy", "Your organization does not allow this server.");
    if (!offered || offered.disabled)
      throw new ExtRefusal("not_available", `${label} is not available for this item now.`);
    switch (request.action) {
      case "open_file":
        return {
          reply: { outcome: "done", open: { path: entry.path!, kind: "file" }, reload: false },
        };
      case "check":
        return this.startCheck("check", directory, [this.target(entry)], false);
      case "disable":
        await this.save(() => disableMcpServer(directory!, entry.name));
        return this.done({ reload: true });
      case "reject":
        await this.save(() => rejectProjectMcpServer(directory!, entry.name));
        return this.done({ reload: false });
      case "approve":
      case "enable":
        return this.use(request, request.action, entry, directory!);
      case "sign_in":
        return this.signIn(request, entry, directory);
      case "sign_out":
        return this.signOut(request, entry, directory);
      case "edit":
        return this.edit(request, entry, directory);
      default:
        return this.remove(request, entry, directory);
    }
  }

  private async listAction(
    request: McpActionRequest,
    directory: string | undefined,
  ): Promise<McpActionOutcome> {
    const add = MCP_ADD_ACTIONS.find((candidate) => candidate === request.action);
    if (add) return this.add(request, add, directory);
    if (request.action === "reset_approvals") return this.resetApprovals(request, directory);
    const inventory = await readMcpInventory(directory);
    if (request.action === "check_all") {
      const targets = inventory.entries
        .filter((entry) =>
          mcpRowActions(entry, mcpCondition(entry, this.context(directory)), directory).some(
            (offered) => offered.id === "check",
          ),
        )
        .map((entry) => this.target(entry));
      if (targets.length === 0)
        return {
          reply: { outcome: "done", message: "There is no server to check.", reload: false },
        };
      return this.startCheck("check_all", directory, targets, false);
    }
    const unreadable = inventory.unreadable.find(
      (file) => unreadableFileAction(file.path).id === request.action,
    );
    if (!unreadable) throw new ExtRefusal("unknown_action", NOT_OFFERED);
    return {
      reply: { outcome: "done", open: { path: unreadable.path, kind: "file" }, reload: false },
    };
  }

  private target(entry: McpServerEntry): CheckTarget {
    return { rowId: entry.id, name: entry.name, runtime: entry.runtime! };
  }

  /** A change written to a file is announced by the watch that sees the file change. */
  private done(reply: { message?: string; rowId?: string; reload: boolean }): McpActionOutcome {
    return { reply: { outcome: "done", ...reply } };
  }

  private async save(write: () => Promise<void> | void): Promise<void> {
    try {
      await write();
    } catch {
      throw new ExtStoreFailure("Saving failed.");
    }
  }

  private binding(
    request: McpActionRequest,
    directory: string | undefined,
    subject: unknown,
  ): ConfirmationBinding {
    return {
      area: MCP_AREA,
      action: request.action,
      rowId: request.id,
      directory,
      input: request.input,
      subject,
    };
  }

  /** Asks for a confirmation bound to the request and to `subject`, what it would change. */
  private ask(
    request: McpActionRequest,
    directory: string | undefined,
    subject: unknown,
    content: () => ConfirmationContent,
  ): McpActionOutcome {
    const binding = this.binding(request, directory, subject);
    return {
      reply: {
        outcome: "confirm",
        confirmation: this.host.confirmations.issue(binding, content()),
      },
    };
  }

  /** Spends the request's token; refused unless it was issued for this very request and subject. */
  private redeem(request: McpActionRequest, directory: string | undefined, subject: unknown): void {
    this.host.confirmations.redeem(
      request.confirm ?? "",
      this.binding(request, directory, subject),
    );
  }

  /** The confirmation a request needs, or nothing once its token is spent. */
  private confirmation(
    request: McpActionRequest,
    directory: string | undefined,
    subject: unknown,
    content: () => ConfirmationContent,
  ): McpActionOutcome | undefined {
    if (request.confirm === undefined) return this.ask(request, directory, subject, content);
    this.redeem(request, directory, subject);
    return undefined;
  }

  private async add(
    request: McpActionRequest,
    action: McpAddAction,
    directory: string | undefined,
  ): Promise<McpActionOutcome> {
    if (request.input === undefined)
      return { reply: { outcome: "input", form: addForm(action, directory) } };
    const plan = addPlan(action, request.input, directory, this.host.parseCommand);
    const cwd = directory ?? userOnlyDirectory();
    const path = mcpConfigPath(cwd, plan.scope);
    const subject = { scope: plan.scope, entries: plan.additions, file: fileState(path) };
    if (request.confirm === undefined) {
      let configs: Record<string, McpServerConfig>;
      try {
        configs = admitMcpEntries(cwd, plan.scope, plan.additions);
      } catch (error) {
        refusalOf(error, plan);
      }
      const inventory = await readMcpInventory(directory);
      return this.ask(request, directory, subject, () =>
        addConfirmation({
          scope: plan.scope,
          directory,
          servers: plan.additions.map(({ name }) => ({ name, config: configs[name]! })),
          inventory,
          commandWarnings: plan.commandWarnings,
        }),
      );
    }
    this.redeem(request, directory, subject);
    let configs: Record<string, McpServerConfig>;
    try {
      configs = addMcpEntries(cwd, plan.scope, plan.additions).configs;
    } catch (error) {
      refusalOf(error, plan);
    }
    const servers = plan.additions.map(({ name }) => ({ name, config: configs[name]! }));
    const notice = await this.keepClientSecret(
      plan.clientSecret,
      plan.clientSecret ? configs[plan.clientSecret.name] : undefined,
    );
    const targets = servers.map(({ name, config }) => ({
      rowId: opaqueId(plan.scope, path, name),
      name,
      runtime: expandServerEnvironment(config),
    }));
    return this.startCheck(action, directory, targets, true, notice);
  }

  /** A client secret goes with the sign-in record, never into the file; says so when it could not. */
  private async keepClientSecret(
    secret: McpAddPlan["clientSecret"],
    config: McpServerConfig | undefined,
  ): Promise<string | undefined> {
    if (!secret || !config) return undefined;
    const runtime = expandServerEnvironment(config);
    const endpoint = runtime.type === "http" || runtime.type === "sse" ? runtime.url : undefined;
    try {
      await patchOAuthRecord(
        secret.name,
        { client: { clientId: secret.clientId, clientSecret: secret.secret } },
        endpoint,
      );
      return undefined;
    } catch {
      return "Server added, but the client secret could not be stored.";
    }
  }

  private async use(
    request: McpActionRequest,
    action: "approve" | "enable",
    entry: McpServerEntry,
    directory: string,
  ): Promise<McpActionOutcome> {
    const subject = { definition: definitionState(entry.runtime), file: fileState(entry.path) };
    const asked = this.confirmation(request, directory, subject, () =>
      useConfirmation({ action, name: entry.name, config: entry.config!, directory }),
    );
    if (asked) return asked;
    await this.save(() =>
      action === "approve"
        ? approveProjectMcpServer(directory, entry.name)
        : enableMcpServer(directory, entry.name),
    );
    return this.startCheck(action, directory, [this.target(entry)], true);
  }

  private signIn(
    request: McpActionRequest,
    entry: McpServerEntry,
    directory: string | undefined,
  ): McpActionOutcome {
    const config = entry.runtime;
    if (!signsInWithOAuth(config)) throw new ExtRefusal("unknown_action", NOT_OFFERED);
    const subject = { definition: definitionState(config), file: fileState(entry.path) };
    const asked = this.confirmation(request, directory, subject, () =>
      signInConfirmation(entry.name, config),
    );
    if (asked) return asked;
    const title = displayMcpServerName(entry.name);
    const check = new McpServerCheck();
    const last = this.checks.last(entry.id, config);
    const place = directory ?? homedir();
    /**
     * The server's challenge: from the last check, or a check now when this connection made none.
     * A check the stored sign-in let through is asked again without it, as a signed-out client.
     */
    const challengeOf = async (progress: OperationProgress) => {
      let result = last?.result;
      if (!result) {
        result = await check.run(entry.name, config, place, () => {});
        progress.signal.throwIfAborted();
        this.checks.record(entry.id, config, result, new Date(this.host.now()));
        if (result.kind === "failed") throw new OperationFailure(result.message);
        progress.step("Finding the sign-in service…");
      }
      if (result.kind === "needs-auth") return result.challenge;
      return signedOutChallenge(entry.name, config, progress.signal);
    };
    const { operation, begin } = this.host.operations.start({
      area: MCP_AREA,
      action: "sign_in",
      rowIds: [entry.id],
      directory,
      title: `Signing in to ${title}`,
      step: last ? "Finding the sign-in service…" : `Checking ${title}…`,
      cancellable: true,
      reload: true,
      run: async (progress) => {
        await signInToServer({
          name: entry.name,
          config,
          challenge: await challengeOf(progress),
          progress,
          now: () => this.host.now(),
        });
        progress.resume(`Checking ${title}…`);
        const result = await check.run(entry.name, config, place, () => {});
        if (!progress.signal.aborted)
          this.checks.record(entry.id, config, result, new Date(this.host.now()));
        this.host.changed(directory);
        return { message: `Signed in to ${title}.` };
      },
      stop: () => check.stop(),
    });
    return { reply: { outcome: "started", operation }, afterReply: begin };
  }

  private async signOut(
    request: McpActionRequest,
    entry: McpServerEntry,
    directory: string | undefined,
  ): Promise<McpActionOutcome> {
    const config = entry.runtime;
    if (config?.type !== "http" && config?.type !== "sse")
      throw new ExtRefusal("unknown_action", NOT_OFFERED);
    const subject = { definition: definitionState(config), file: fileState(entry.path) };
    const asked = this.confirmation(request, directory, subject, () =>
      signOutConfirmation(entry.name),
    );
    if (asked) return asked;
    let message: string;
    try {
      message = await signOutOfServer(entry.name, config);
    } catch {
      throw new ExtStoreFailure("Saving failed.");
    }
    this.checks.forget(entry.id);
    return this.done({ message, reload: true });
  }

  private async toolAction(
    request: McpActionRequest,
    id: string,
    directory: string | undefined,
  ): Promise<McpActionOutcome> {
    const { view } = await this.tool(directory, id);
    const off = request.action === MCP_TOOL_ACTIONS.off.id;
    const action = off ? MCP_TOOL_ACTIONS.off : MCP_TOOL_ACTIONS.on;
    const offered = off ? view.denyRules.length === 0 : view.denyRules.length > 0;
    if (!offered || (!off && toolOnBlockedBy(view)))
      throw new ExtRefusal("not_available", `${action.label} is not available for this item now.`);
    if (off) {
      if (request.input === undefined)
        return { reply: { outcome: "input", form: toolOffForm(view, directory) } };
      if (isManagedPermissionRulesOnly())
        throw new ExtRefusal("policy", "Your organization allows only its own rules.");
      const scope = choiceField(request.input, toolScopeField(directory)) as RuleFileScope;
      await this.writeRule(() =>
        addPermissionRule({
          scope,
          ...(directory !== undefined ? { directory } : {}),
          behavior: "deny",
          rule: view.wireName,
        }),
      );
      return this.done({ message: `Turned off ${view.wireName}.`, reload: false });
    }
    const removable = view.denyRules.flatMap((rule) => (rule.removable ? [rule.removable] : []));
    const files = removable.map((scope) => fileState(ruleFilePath(scope, directory)));
    const asked = this.confirmation(request, directory, { rule: view.wireName, files }, () =>
      toolOnConfirmation(view),
    );
    if (asked) return asked;
    for (const scope of new Set(removable))
      await this.writeRule(() =>
        removePermissionRule({
          scope,
          ...(directory !== undefined ? { directory } : {}),
          behavior: "deny",
          rule: view.wireName,
        }),
      );
    return this.done({ message: `Turned on ${view.wireName}.`, reload: false });
  }

  /** A rule file that is not valid JSON is refused with its own sentence; any other failure is saving's. */
  private async writeRule(write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (error) {
      throw new ExtStoreFailure(
        error instanceof RuleFileRefusal ? error.message : "Saving failed.",
      );
    }
  }

  /** The stored entry and its file as the edit form was built from them. */
  private revision(entry: McpServerEntry): string {
    return opaqueId(JSON.stringify(entry.raw ?? null), fileState(entry.path));
  }

  private async edit(
    request: McpActionRequest,
    entry: McpServerEntry,
    directory: string | undefined,
  ): Promise<McpActionOutcome> {
    const scope = entry.scope;
    const path = entry.path;
    if (scope === "plugin" || path === undefined)
      throw new ExtRefusal("unknown_action", NOT_OFFERED);
    const revision = this.revision(entry);
    if (request.input === undefined)
      return { reply: { outcome: "input", form: editForm(entry, revision) } };
    if (request.input.revision !== revision)
      throw new ExtRefusal("stale", "This changed since you opened it. Open it again.");
    const plan = editPlan(entry, request.input);
    const fields = { nameField: plan.definitionField, definitionField: plan.definitionField };
    const cwd = directory ?? userOnlyDirectory();
    let config: McpServerConfig;
    try {
      config = admitMcpReplacement(cwd, { name: entry.name, entry: plan.entry });
    } catch (error) {
      refusalOf(error, fields);
    }
    const inventory = await readMcpInventory(directory);
    const asked = this.confirmation(request, directory, { revision, entry: plan.entry }, () =>
      editConfirmation({
        scope,
        directory,
        server: { name: entry.name, config },
        typedValues: plan.typedValues,
        inventory,
      }),
    );
    if (asked) return asked;
    try {
      replaceMcpEntry(cwd, { name: entry.name, scope, path, entry: plan.entry });
    } catch (error) {
      refusalOf(error, fields);
    }
    const notice = await this.keepClientSecret(plan.clientSecret, config);
    const target = { rowId: entry.id, name: entry.name, runtime: expandServerEnvironment(config) };
    return this.startCheck("edit", directory, [target], true, notice);
  }

  private async remove(
    request: McpActionRequest,
    entry: McpServerEntry,
    directory: string | undefined,
  ): Promise<McpActionOutcome> {
    const scope = entry.scope;
    const path = entry.path;
    if (scope === "plugin" || path === undefined)
      throw new ExtRefusal("not_available", "Remove… is not available for this item now.");
    const asked = this.confirmation(request, directory, { file: fileState(path) }, () =>
      removeConfirmation(entry.name, path),
    );
    if (asked) return asked;
    const cwd = directory ?? userOnlyDirectory();
    await this.save(async () => {
      removeMcpEntry(cwd, { name: entry.name, scope, path });
      if (entry.config) await forgetOrphanedSignIns(cwd, entry.name, [entry.config]);
    });
    return this.done({
      message: `Removed MCP server "${entry.name}" from ${scope} config`,
      reload: true,
    });
  }

  private async resetApprovals(
    request: McpActionRequest,
    directory: string | undefined,
  ): Promise<McpActionOutcome> {
    if (directory === undefined)
      throw new ExtRefusal("needs_directory", "Choose a project folder to reset its approvals.");
    const local = mcpConfigPath(directory, "local");
    const asked = this.confirmation(request, directory, { file: fileState(local) }, () =>
      resetConfirmation(directory),
    );
    if (asked) return asked;
    await this.save(() => resetProjectMcpChoices(directory));
    const rows = (await loadMcpServerStates(directory)).filter(
      (row) => row.source.scope === "project",
    );
    return this.done({
      message: projectChoicesResetReport(rows).join(" "),
      reload: true,
    });
  }

  /** Checks the servers in one operation; each result is the row's state for this connection. */
  private startCheck(
    action: string,
    directory: string | undefined,
    targets: CheckTarget[],
    reload: boolean,
    notice?: string,
  ): McpActionOutcome {
    const several = targets.length > 1;
    const first = targets[0]!;
    const title = (target: CheckTarget) => displayMcpServerName(target.name);
    const check = new McpServerCheck();
    const { operation, begin } = this.host.operations.start({
      area: MCP_AREA,
      action,
      rowIds: targets.map((target) => target.rowId),
      directory,
      title: several ? `Checking ${targets.length} servers` : `Checking ${title(first)}`,
      step: several ? `Checking ${targets.length} servers…` : "Connecting…",
      ...(several ? { progress: { done: 0, total: targets.length } } : {}),
      cancellable: true,
      reload,
      run: async (progress) => {
        for (const target of targets) this.landed.delete(target.rowId);
        let done = 0;
        // Every server is checked at once; each row's result is recorded and announced as it lands.
        const results = await Promise.all(
          targets.map(async (target) => {
            const result = await check.run(
              target.name,
              target.runtime,
              directory ?? homedir(),
              () => {
                if (!several) progress.step("Listing tools…");
              },
            );
            if (progress.signal.aborted) return null;
            this.checks.record(target.rowId, target.runtime, result, new Date(this.host.now()));
            this.landed.add(target.rowId);
            this.host.changed(directory);
            done += 1;
            if (several && done < targets.length)
              progress.step(`Checked ${title(target)}`, { done, total: targets.length });
            return result;
          }),
        );
        const landed = results.filter((result): result is McpCheckResult => result !== null);
        const outcome = several
          ? checkAllSentence(landed)
          : checkSentence(title(first), landed[0]!);
        return { message: notice ? `${notice} ${outcome}` : outcome };
      },
      stop: () => check.stop(),
    });
    return { reply: { outcome: "started", operation }, afterReply: begin };
  }
}

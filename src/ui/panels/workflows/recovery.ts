import type { WorkflowAgentStatus } from "@/engine/background/workflows/runtime/store/types.ts";
import {
  saveWorkflowTaskDecisions,
  type WorkflowDecisionRoute,
  type WorkflowTaskDecision,
} from "@/engine/background/workflows/runtime/task-decisions.ts";
import { defaultEffortForModel, effortLevelsForModel } from "@/engine/model/catalog.ts";
import { availableModelListing } from "@/engine/model/facts/available-models.ts";
import { workflowRecoverySession } from "@/kernel/channels/workflow-tasks.ts";
import { errorMessage } from "@/kernel/std/errno.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";
import { providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { listSelectKey } from "@/ui/chrome/list-select-keys.ts";
import {
  type ListPanelSpec,
  listPanelPageSize,
  renderListPanel,
} from "@/ui/chrome/string-view-panel.ts";
import { workflowFailureLabel, workflowFailureReason } from "./failure-reason.ts";
import { recoverableWorkflowAgents, type WorkflowListItem } from "./items.ts";

type RecoveryView = "tasks" | "models" | "effort" | "confirm";
interface RecoveryRoute extends WorkflowDecisionRoute {
  label: string;
}
/** Decisions are saved separately from execution; Resume now is an explicit final action. */
export class WorkflowRecoveryPicker {
  private view: RecoveryView = "tasks";
  private cursor = 0;
  private pageRows = 1;
  private readonly selected = new Set<string>();
  private targets: string[] = [];
  private routes: RecoveryRoute[] = [];
  private route: RecoveryRoute | undefined;
  private efforts: EffortLevel[] = [];
  private decision: WorkflowTaskDecision = { action: "skip" };
  private readonly saved = new Map<string, string>();
  private message =
    "Mark failed tasks, then choose an action. No provider changes without confirmation.";
  private busy = false;
  private cancelled = false;

  constructor(
    private readonly item: WorkflowListItem,
    private readonly changed: () => void,
    private readonly back: () => void,
    private readonly resumed: (taskId: string) => void,
    initialTaskId?: string,
  ) {
    this.cursor = Math.max(
      0,
      this.agents().findIndex((agent) => agent.taskId === initialTaskId),
    );
  }
  dispose(): void {
    this.cancelled = true;
  }
  private agents(): WorkflowAgentStatus[] {
    return recoverableWorkflowAgents(this.item);
  }
  private currentTargets(): string[] {
    if (this.selected.size) return [...this.selected];
    const taskId = this.agents()[this.cursor]?.taskId;
    return taskId ? [taskId] : [];
  }
  render(width: number, rows: number): string[] {
    const agents = this.agents();
    let title = "Failed tasks";
    let items: ListPanelSpec["items"] = agents.map((agent) => ({
      id: agent.taskId!,
      label: `${this.selected.has(agent.taskId!) ? "[x]" : "[ ]"} ${agent.label}`,
      value: this.saved.get(agent.taskId!) ?? workflowFailureLabel(agent.failureCategory),
    }));
    let hints: [string, string][] = [
      ["↑/↓", "choose"],
      ["Space", "mark"],
      ["m", "Retry with model…"],
      ["r", "Retry (same route)"],
      ["k", "Skip"],
      ["Enter", this.item.status === "running" ? "Pause and resume now" : "Resume now"],
      ["Esc", "back"],
    ];
    if (this.view === "models") {
      title = `Retry with model · ${this.targets.length} tasks`;
      items = this.routes.map((route) => ({
        id: `${route.provider}/${route.model}`,
        label: route.label,
        value: route.model,
      }));
      hints = [
        ["↑/↓", "model"],
        ["Enter", "choose effort"],
        ["Esc", "back"],
      ];
    } else if (this.view === "effort") {
      title = `Effort · ${this.route?.label ?? "model"}`;
      items = this.efforts.map((effort) => ({ id: effort, label: effort }));
      hints = [
        ["↑/↓", "effort"],
        ["Enter", "review"],
        ["Esc", "back"],
      ];
    } else if (this.view === "confirm") {
      title = "Confirm task decisions";
      const label =
        this.decision.action === "skip" ? "Skip selected tasks" : "Retry selected tasks";
      items = [
        {
          id: "confirm",
          label: `${label} (${this.targets.length})`,
          value:
            this.decision.action === "retry"
              ? (this.route?.label ?? "same route")
              : "Return null; no dispatch",
        },
      ];
      hints = [
        ["Enter", "confirm and save"],
        ["Esc", "cancel"],
      ];
    }
    const spec: ListPanelSpec = {
      command: "/workflows",
      title,
      subtitle: `${this.selected.size} marked · ${this.saved.size} decisions saved`,
      items,
      cursor: this.cursor,
      ...(this.view === "tasks" && agents[this.cursor]
        ? { focusedDetail: workflowFailureReason(agents[this.cursor]?.resultPreview) }
        : {}),
      maxRows: rows,
      bodySuffix: ["", this.busy ? "Saving…" : this.message],
      footerHints: hints,
    };
    this.pageRows = listPanelPageSize(spec, width);
    return renderListPanel(spec, width);
  }
  handleKey(key: KeyEventData): void {
    if (this.busy) return;
    if (key.name === "escape") {
      if (this.view === "tasks") {
        this.dispose();
        this.back();
        return;
      }
      this.view = "tasks";
      this.cursor = 0;
      this.changed();
      return;
    }
    const count = {
      tasks: this.agents().length,
      models: this.routes.length,
      effort: this.efforts.length,
      confirm: 1,
    }[this.view];
    const taskAction =
      this.view === "tasks" &&
      !key.ctrl &&
      !key.meta &&
      ["m", "k", "r"].includes(key.sequence ?? "");
    const moved = taskAction
      ? undefined
      : listSelectKey(key, { cursor: this.cursor, count, pageSize: this.pageRows });
    if (moved) this.cursor = moved.cursor;
    if (this.view === "tasks") {
      if (key.sequence === " " || key.name === "space") {
        const id = this.agents()[this.cursor]?.taskId;
        if (id) {
          if (this.selected.has(id)) this.selected.delete(id);
          else this.selected.add(id);
        }
      } else if (!key.ctrl && !key.meta && ["m", "k", "r"].includes(key.sequence ?? "")) {
        this.targets = this.currentTargets();
        if (!this.targets.length) return;
        if (key.sequence === "m") this.openModels();
        else {
          this.decision = key.sequence === "k" ? { action: "skip" } : { action: "retry" };
          this.route = undefined;
          this.view = "confirm";
          this.cursor = 0;
        }
      } else if (key.name === "return") {
        void this.resume();
      }
    } else if (key.name === "return" || moved?.activate) {
      if (this.view === "models") this.chooseModel();
      else if (this.view === "effort") {
        const effort = this.efforts[this.cursor];
        if (this.route && effort) {
          this.decision = {
            action: "retry",
            route: { provider: this.route.provider, model: this.route.model, effort },
          };
          this.view = "confirm";
          this.cursor = 0;
        }
      } else void this.save();
    }
    this.changed();
  }
  private openModels(): void {
    try {
      const ctx = workflowRecoverySession().context();
      this.routes = availableModelListing(
        ctx.multiProvider === true ? undefined : ctx.provider,
        ctx,
      ).flatMap((group) =>
        group.models.map((model) => ({
          provider: group.provider,
          model: model.id,
          label: `${providerDisplayName(group.provider)} · ${model.display}`,
        })),
      );
      if (!this.routes.length)
        throw new Error("No models with credentials and remaining quota are available.");
      this.view = "models";
      this.cursor = 0;
    } catch (error) {
      this.message = errorMessage(error);
    }
  }
  private chooseModel(): void {
    this.route = this.routes[this.cursor];
    if (!this.route) return;
    this.efforts = [...effortLevelsForModel(this.route)];
    this.cursor = Math.max(0, this.efforts.indexOf(defaultEffortForModel(this.route)!));
    if (this.efforts.length) this.view = "effort";
    else {
      this.decision = {
        action: "retry",
        route: { provider: this.route.provider, model: this.route.model },
      };
      this.view = "confirm";
      this.cursor = 0;
    }
  }
  private async save(): Promise<void> {
    this.busy = true;
    this.changed();
    try {
      const count = await saveWorkflowTaskDecisions({
        runId: this.item.runId,
        ctx: workflowRecoverySession().context(),
        entries: this.targets.map((taskId) => ({ taskId, decision: this.decision })),
      });
      for (const id of this.targets)
        this.saved.set(
          id,
          this.decision.action === "skip"
            ? "Skip saved"
            : `Retry saved · ${this.route?.label ?? "same route"}`,
        );
      this.selected.clear();
      this.message = `${count} decisions committed. Continue selecting, or press Enter to ${this.item.status === "running" ? "pause the live run and resume" : "resume now"}.`;
      this.view = "tasks";
      this.cursor = 0;
    } catch (error) {
      this.message = errorMessage(error);
    } finally {
      this.busy = false;
      if (!this.cancelled) this.changed();
    }
  }
  private async resume(): Promise<void> {
    this.busy = true;
    this.changed();
    try {
      const id = await workflowRecoverySession().resume(this.item.runId);
      if (!this.cancelled) this.resumed(id);
    } catch (error) {
      this.message = errorMessage(error);
    } finally {
      this.busy = false;
      if (!this.cancelled) this.changed();
    }
  }
}

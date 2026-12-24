import { normalizeTokenLimitInput } from "@/engine/providers/openai/models.ts";
import { clampIndex } from "@/kernel/std/math.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { listSelectKey } from "@/ui/chrome/list-select-keys.ts";
import { searchKeyTransition } from "@/ui/chrome/panel-search.ts";
import type { OpenAiCustomActions } from "@/ui/panels/login/actions.ts";
import {
  type CustomModelPhase,
  contextMessage,
  contextWindowText,
  customModelSearchActive,
  filteredCustomModels,
  outputTokenLimitText,
  type Phase,
} from "@/ui/panels/login/flow.ts";

export interface OpenAiCustomFlowDeps {
  actions: OpenAiCustomActions;
  setPhase: (phase: Phase) => void;
  leave: () => void;
  pageSize?: number | undefined;
  applyText: (
    field: "custom-url" | "custom-api-key" | "manual-model" | "context-window" | "output-limit",
    key: KeyEventData,
  ) => void;
}

function syncSelectedCustomModel(phase: CustomModelPhase): CustomModelPhase {
  const models = filteredCustomModels(phase);
  const cursor = clampIndex(phase.cursor, models.length + 1);
  const selected = models[cursor];
  return {
    ...phase,
    cursor,
    model: selected?.id ?? phase.model,
    contextWindow: contextWindowText(selected?.contextWindow, phase.contextWindow),
  };
}

function activateCustomModelSelection(phase: CustomModelPhase, deps: OpenAiCustomFlowDeps): void {
  const models = filteredCustomModels(phase);
  const cursor = clampIndex(phase.cursor, models.length + 1);
  if (cursor >= models.length) {
    deps.setPhase({ ...phase, manual: true, model: "", searchFocused: false });
    return;
  }
  const selected = models[cursor];
  const model = selected?.id ?? phase.model;
  const contextWindow = contextWindowText(selected?.contextWindow, phase.contextWindow);
  deps.setPhase({
    kind: "custom",
    step: "context",
    url: phase.url,
    apiKey: phase.apiKey,
    model,
    contextWindow,
    outputTokenLimit: phase.outputTokenLimit,
    status: "input",
    message: contextMessage(contextWindow),
  });
}

function handleModelListKey(
  phase: CustomModelPhase,
  key: KeyEventData,
  deps: OpenAiCustomFlowDeps,
): void {
  if (customModelSearchActive(phase)) {
    const next = searchKeyTransition({
      state: {
        focused: phase.searchFocused ?? false,
        query: phase.searchQuery ?? "",
        ...(phase.searchCursor !== undefined ? { cursorOffset: phase.searchCursor } : {}),
      },
      key,
      policy: "slash-only",
      atListTop: phase.cursor === 0,
    });
    if (next !== undefined) {
      const queryChanged = next.state.query !== (phase.searchQuery ?? "");
      deps.setPhase(
        syncSelectedCustomModel({
          ...phase,
          searchFocused: next.state.focused,
          searchQuery: next.state.query,
          searchCursor: next.state.cursorOffset,
          ...(queryChanged ? { cursor: 0 } : {}),
        }),
      );
      return;
    }
    if (phase.searchFocused) return;
  }

  if (key.name === "escape") {
    if ((phase.searchQuery ?? "").length > 0) {
      deps.setPhase(
        syncSelectedCustomModel({
          ...phase,
          searchQuery: "",
          searchFocused: false,
          searchCursor: undefined,
          cursor: 0,
        }),
      );
      return;
    }
    deps.leave();
    return;
  }
  if (key.name === "left") {
    deps.leave();
    return;
  }

  const models = filteredCustomModels(phase);
  const actionCount = models.length + 1;
  const cursor = clampIndex(phase.cursor, actionCount);
  const action = listSelectKey(key, {
    cursor,
    count: actionCount,
    pageSize: deps.pageSize,
  });
  if (action !== undefined) {
    const nextPhase = syncSelectedCustomModel({ ...phase, cursor: action.cursor });
    if (action.activate) {
      activateCustomModelSelection(nextPhase, deps);
      return;
    }
    deps.setPhase(nextPhase);
    return;
  }
  if (key.name === "tab") {
    deps.setPhase(syncSelectedCustomModel({ ...phase, cursor: (cursor + 1) % actionCount }));
    return;
  }
  if (!key.ctrl && !key.meta && key.sequence?.toLowerCase() === "m") {
    deps.setPhase({ ...phase, manual: true, model: "", searchFocused: false });
    return;
  }
  if (key.name === "return") {
    activateCustomModelSelection({ ...phase, cursor }, deps);
  }
}

export function handleOpenAiCustomKey(
  phase: Extract<Phase, { kind: "custom" }>,
  key: KeyEventData,
  deps: OpenAiCustomFlowDeps,
): void {
  if (phase.step === "credentials") {
    if (key.name === "escape") {
      deps.leave();
      return;
    }
    if (phase.status === "discovering") return;
    if (key.name === "tab" || key.name === "down" || key.name === "up") {
      deps.setPhase({
        ...phase,
        field: ((phase.field + 1) % 2) as 0 | 1,
        status: "input",
      });
      return;
    }
    if (key.name === "return") {
      if (phase.field === 0) {
        deps.setPhase({ ...phase, field: 1, status: "input", message: "" });
      } else {
        deps.actions.discoverOpenAiModels(phase);
      }
      return;
    }
    deps.applyText(phase.field === 0 ? "custom-url" : "custom-api-key", key);
    return;
  }

  if (phase.step === "model") {
    if (phase.manual) {
      if (key.name === "escape") {
        deps.leave();
        return;
      }
      if (key.name === "tab" && phase.models.length > 0) {
        deps.setPhase({
          ...phase,
          manual: false,
          cursor: 0,
          searchQuery: "",
          searchFocused: false,
          searchCursor: undefined,
          model: phase.models[0]?.id ?? "",
          contextWindow: contextWindowText(phase.models[0]?.contextWindow, phase.contextWindow),
        });
        return;
      }
      if (key.name === "return") {
        if (phase.model.trim().length === 0) {
          deps.setPhase({ ...phase, message: "model id is required" });
          return;
        }
        deps.setPhase({
          kind: "custom",
          step: "context",
          url: phase.url,
          apiKey: phase.apiKey,
          model: phase.model.trim(),
          contextWindow: phase.contextWindow,
          outputTokenLimit: phase.outputTokenLimit,
          status: "input",
          message: contextMessage(phase.contextWindow),
        });
        return;
      }
      deps.applyText("manual-model", key);
      return;
    }
    handleModelListKey(phase, key, deps);
    return;
  }

  if (phase.step === "context") {
    if (key.name === "escape") {
      deps.leave();
      return;
    }
    if (key.name === "return") {
      deps.setPhase({
        kind: "custom",
        step: "output",
        url: phase.url,
        apiKey: phase.apiKey,
        model: phase.model,
        contextWindow: phase.contextWindow,
        outputTokenLimit: outputTokenLimitText(phase.outputTokenLimit, phase.contextWindow),
        status: "input",
        message: "Type max output tokens. 8192 is a good default for gpt-oss-120b.",
      });
      return;
    }
    deps.applyText("context-window", key);
    return;
  }

  if (phase.step === "output") {
    if (key.name === "escape") {
      deps.leave();
      return;
    }
    if (key.name === "return") {
      const limit = normalizeTokenLimitInput(phase.outputTokenLimit);
      if (limit === null) {
        deps.setPhase({
          ...phase,
          status: "fail",
          message: "output token limit is required",
        });
        return;
      }
      deps.actions.startOpenAiTest({ ...phase, outputTokenLimit: String(limit) }, phase.model);
      return;
    }
    deps.applyText("output-limit", key);
    return;
  }

  if (key.name === "left" || key.name === "escape") {
    deps.leave();
    return;
  }

  if (phase.step === "test_failed") {
    if (key.name === "up" || key.name === "down" || key.name === "tab") {
      deps.setPhase({ ...phase, cursor: phase.cursor === 0 ? 1 : 0 });
      return;
    }
    if (key.name === "return") {
      if (phase.cursor === 0) {
        deps.actions.saveOpenAiCustomConfig(
          phase.url,
          phase.apiKey,
          phase.model,
          normalizeTokenLimitInput(phase.contextWindow) ?? 200_000,
          normalizeTokenLimitInput(phase.outputTokenLimit) ?? undefined,
          "saved despite failed test",
        );
      } else {
        deps.setPhase({
          kind: "custom",
          step: "credentials",
          field: 0,
          url: phase.url,
          apiKey: phase.apiKey,
          model: phase.model,
          contextWindow: phase.contextWindow,
          outputTokenLimit: phase.outputTokenLimit,
          status: "input",
          message: "",
        });
      }
    }
  }
}

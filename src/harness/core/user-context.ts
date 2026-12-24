import type { CategorizedLayer, LayerContext } from "@/harness/composer/types.ts";
import { renderUserContextInner } from "@/harness/reminders/reminders.ts";

export const userContextLayer: CategorizedLayer = {
  name: "user-context",
  kind: "user",
  bundleKey: "user-context",
  render(ctx: LayerContext) {
    const out: { memory?: string; gitStatus?: string } = {};
    if (ctx.memorySection) out.memory = ctx.memorySection;
    if (ctx.gitStatus) out.gitStatus = ctx.gitStatus;
    return renderUserContextInner(out);
  },
};

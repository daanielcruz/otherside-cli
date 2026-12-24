import { spyOn } from "bun:test";
import "./steering-fixture.ts";
import { Agent } from "@/engine/queue/index.ts";
import { loadConfigSync } from "@/kernel/config/config.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { getProcessBroker } from "@/store/app-store/broker.ts";

let agent: Agent | undefined;
const runTurn = Agent.prototype.runTurn;
spyOn(Agent.prototype, "runTurn").mockImplementation(function (this: Agent, ...args) {
  agent = this;
  return runTurn.apply(this, args);
});

const spawn = Bun.spawn;
spyOn(Bun, "spawn").mockImplementation(
  new Proxy(spawn, {
    apply(target, receiver: unknown, args: unknown[]) {
      const options = args[1] ?? args[0];
      if (
        isRecord(options) &&
        isRecord(options.env) &&
        typeof options.env.PROMPT_TEXT === "string"
      ) {
        process.send?.({ kind: "provider-request", operation: "prompt-hook-spawn" });
        if (options.env.PROMPT_TEXT.includes("spawn-failure"))
          throw new Error("fixture hook spawn failed");
      }
      return Reflect.apply(target, receiver, args);
    },
  }),
);

process.on("message", (message: unknown) => {
  if (!isRecord(message)) return;
  if (message.release === "prompt-write") {
    getProcessBroker()?.dispatch({ kind: "set_permission_mode", mode: "yolo" });
  }
  if (message.operation !== "replace-prompt-hooks" || !agent) return;
  agent.deps.config = loadConfigSync();
  process.send?.({ kind: "provider-request", operation: "prompt-hooks-replaced" });
});

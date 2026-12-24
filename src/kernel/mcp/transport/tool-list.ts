import { TOOLS_CHANGED_NOTICE } from "@/kernel/mcp/protocol/constants.ts";
import type { McpToolInfo } from "@/kernel/mcp/protocol/types.ts";

/**
 * A server's tools as last listed. The list stands until the server says it
 * changed; a listing already under way when it does is returned to its caller
 * but not kept, since it may describe the catalog from before the change.
 */
export class ServerToolList {
  private tools: McpToolInfo[] | null = null;
  private generation = 0;

  async read(list: () => Promise<McpToolInfo[]>): Promise<McpToolInfo[]> {
    if (this.tools) return this.tools;
    const generation = this.generation;
    const tools = await list();
    if (generation === this.generation) this.tools = tools;
    return tools;
  }

  /** Every notice the server sends passes here; only a change to its tools matters. */
  observe(method: string): void {
    if (method === TOOLS_CHANGED_NOTICE) this.forget();
  }

  forget(): void {
    this.generation += 1;
    this.tools = null;
  }
}

import { statSync } from "node:fs";
import { ConfirmationStore } from "./confirmations.ts";
import type { McpCommandParser } from "./mcp/add.ts";
import { type McpActionOutcome, McpArea } from "./mcp/index.ts";
import { OperationStore } from "./operations.ts";
import { ExtRefusal } from "./refusal.ts";
import { TRUST_AREA } from "./trust/declaration.ts";
import { TrustArea, untrustedFolderNotice } from "./trust/index.ts";
import { REVIEW_TRUST_ACTION } from "./trust/rows.ts";
import type {
  ExtActionRequest,
  ExtAreaDeclaration,
  ExtDetail,
  ExtList,
  ExtOperation,
} from "./types.ts";
import { ExtensionWatch } from "./watch.ts";

export { ExtInvalidInput, ExtRefusal, ExtStoreFailure } from "./refusal.ts";
export type * from "./types.ts";

export interface ExtListRequest {
  area: string;
  view?: string | undefined;
  directory?: string | undefined;
  /** Folders the client knows, listed beside the agent's own by an area that lists folders. */
  folders?: string[] | undefined;
  cursor?: string | undefined;
}

export interface ExtDetailRequest {
  area: string;
  id: string;
  view?: string | undefined;
  directory?: string | undefined;
}

/**
 * The request's folder as the client named it, so every change and outcome names it back
 * the way the client keys its lists; refused unless it is an existing directory.
 */
function requestDirectory(directory: string | undefined): string | undefined {
  if (directory === undefined) return undefined;
  try {
    if (statSync(directory).isDirectory()) return directory;
  } catch {
    // Refused below, as a path that is not a folder.
  }
  throw new ExtRefusal("needs_directory", `${directory} is not an existing folder.`);
}

export type { McpCommandParser } from "./mcp/add.ts";

/** How the extension family reaches the client of its connection, and what it borrows from it. */
export interface ExtensionPort {
  operationChanged(operation: ExtOperation): void;
  /** The lists of `area` for `directory` (all of them when absent) may differ from the client's. */
  areaChanged(area: string, directory: string | undefined): void;
  readonly parseMcpCommand: McpCommandParser;
}

/** What every area answers, with the directory already resolved. */
interface ExtArea {
  readonly declaration: ExtAreaDeclaration;
  list(directory: string | undefined, known: readonly string[]): Promise<ExtList>;
  detail(directory: string | undefined, id: string): Promise<ExtDetail>;
  action(
    request: Omit<ExtActionRequest, "directory" | "area">,
    directory: string | undefined,
  ): Promise<McpActionOutcome>;
}

/** The extension family as one client connection sees it. */
export class ExtensionConnection {
  private readonly confirmations: ConfirmationStore;
  private readonly operations: OperationStore;
  private readonly mcp: McpArea;
  private readonly trust: TrustArea;
  private readonly watch: ExtensionWatch;

  constructor(port: ExtensionPort, now: () => number = Date.now) {
    this.watch = new ExtensionWatch((area, directory) => port.areaChanged(area, directory));
    this.confirmations = new ConfirmationStore(now);
    this.operations = new OperationStore((operation) => port.operationChanged(operation), now);
    this.mcp = new McpArea({
      confirmations: this.confirmations,
      operations: this.operations,
      parseCommand: port.parseMcpCommand,
      changed: (directory) => port.areaChanged(this.mcp.declaration.id, directory),
      now,
    });
    this.trust = new TrustArea(this.confirmations);
  }

  areas(): { areas: ExtAreaDeclaration[] } {
    return { areas: [this.mcp.declaration, this.trust.declaration] };
  }

  private area(id: string, view: string | undefined): ExtArea {
    const area = [this.mcp, this.trust].find((candidate) => candidate.declaration.id === id);
    if (!area || (view !== undefined && !area.declaration.views.some((item) => item.id === view)))
      throw new ExtRefusal("unknown_area", "This agent does not manage that list.");
    return area;
  }

  async list(request: ExtListRequest): Promise<ExtList> {
    const area = this.area(request.area, request.view);
    if (request.cursor !== undefined)
      throw new ExtRefusal("unknown_cursor", "Unknown list position.");
    const directory = requestDirectory(request.directory);
    this.watch.follow(directory);
    const list = await area.list(directory, request.folders ?? []);
    const notice = area === this.trust ? undefined : untrustedFolderNotice(directory);
    return notice ? { ...list, notices: [notice, ...list.notices] } : list;
  }

  async detail(request: ExtDetailRequest): Promise<ExtDetail> {
    const area = this.area(request.area, request.view);
    return area.detail(requestDirectory(request.directory), request.id);
  }

  /** A refusal changes nothing; an accepted action may start work once its reply is sent. */
  async action(request: ExtActionRequest): Promise<McpActionOutcome> {
    const area = this.area(request.area, request.view);
    const { area: _area, directory: requested, ...rest } = request;
    const directory = requestDirectory(requested);
    // What an action writes is announced by the watch, so the folder it acts on is followed.
    this.watch.follow(directory);
    if (area !== this.trust && rest.id === undefined && rest.action === REVIEW_TRUST_ACTION.id)
      return { reply: { outcome: "done", show: { area: TRUST_AREA }, reload: false } };
    return area.action(rest, directory);
  }

  listOperations(): { operations: ExtOperation[] } {
    return { operations: this.operations.list() };
  }

  async cancelOperation(operationId: string): Promise<Record<string, never>> {
    await this.operations.cancel(operationId);
    return {};
  }

  /** Pasted input for a waiting operation; returns once the operation accepted or refused it. */
  async submitOperation(operationId: string, input: string): Promise<Record<string, never>> {
    await this.operations.submit(operationId, input);
    return {};
  }

  /** The connection closed: its tokens die and its operations are cancelled. */
  async close(): Promise<void> {
    this.watch.close();
    this.confirmations.clear();
    await this.operations.close();
  }
}

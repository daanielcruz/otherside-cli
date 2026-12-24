import { isAbsolute } from "node:path";
import type {
  ConfirmationBinding,
  ConfirmationContent,
  ConfirmationStore,
} from "@/engine/extensions/confirmations.ts";
import { ExtRefusal, ExtStoreFailure } from "@/engine/extensions/refusal.ts";
import type {
  ExtAction,
  ExtActionReply,
  ExtActionRequest,
  ExtDetail,
  ExtList,
  ExtNotice,
} from "@/engine/extensions/types.ts";
import { reviewFolderTrust } from "@/engine/folder-trust/held-content.ts";
import {
  clearPathTrusted,
  isHomeFolder,
  isOwnKeyTrusted,
  setPathTrusted,
  trustKeyFor,
} from "@/kernel/config/project-trust.ts";
import { canonicalizeCwd } from "@/kernel/std/fs/paths.ts";
import { trustConfirmation, untrustConfirmation } from "./actions.ts";
import { TRUST_AREA, TRUST_AREA_DECLARATION } from "./declaration.ts";
import { reviewDetail, trustDetail } from "./detail.ts";
import { folderRow, trustFolder, trustFolderList, trustFolders } from "./folders.ts";
import {
  HOME_FOLDER_REFUSAL,
  TRUST_ACTIONS,
  type TrustState,
  trustList,
  trustListActions,
  UNTRUSTED_FOLDER_NOTICE,
} from "./rows.ts";

export type TrustActionRequest = Omit<ExtActionRequest, "directory" | "area">;

/** The folder's trust as it stands now: what it carries, where its trust is kept, who trusts it. */
export function readTrustState(directory: string): TrustState {
  return {
    review: reviewFolderTrust(directory),
    key: canonicalizeCwd(trustKeyFor(directory)),
    ownKeyTrusted: isOwnKeyTrusted(directory),
    homeFolder: isHomeFolder(directory),
  };
}

/** The notice another area's list carries while `directory` is untrusted and holds something back. */
export function untrustedFolderNotice(directory: string | undefined): ExtNotice | undefined {
  if (directory === undefined) return undefined;
  const review = reviewFolderTrust(directory);
  return review.trusted || review.items.length === 0 ? undefined : UNTRUSTED_FOLDER_NOTICE;
}

/** A row of the list across folders names its folder; anything else is not one of its rows. */
function rowFolder(id: string): string {
  if (!isAbsolute(id)) throw new ExtRefusal("unknown_row", "That item is no longer there.");
  return id;
}

/** The folder an action works on, its trust now, and the actions it offers now. */
interface TrustTarget {
  directory: string;
  state: TrustState;
  offered: ExtAction[];
}

/**
 * The folder-trust area for one connection: with a directory, what that folder holds back and
 * trusting it; without one, every folder a trust decision is kept for or the client knows.
 */
export class TrustArea {
  readonly declaration = TRUST_AREA_DECLARATION;

  constructor(private readonly confirmations: ConfirmationStore) {}

  async list(directory: string | undefined, known: readonly string[] = []): Promise<ExtList> {
    if (directory === undefined) return trustFolderList(trustFolders(known, readTrustState));
    return trustList(readTrustState(directory));
  }

  async detail(directory: string | undefined, id: string): Promise<ExtDetail> {
    if (directory === undefined) {
      const folder = trustFolder(rowFolder(id), readTrustState);
      return reviewDetail(folder.state, folderRow(folder));
    }
    const detail = trustDetail(readTrustState(directory), id);
    if (!detail) throw new ExtRefusal("unknown_row", "That item is no longer there.");
    return detail;
  }

  async action(
    request: TrustActionRequest,
    requested: string | undefined,
  ): Promise<{ reply: ExtActionReply }> {
    const action = Object.values(TRUST_ACTIONS).find(
      (candidate) => candidate.id === request.action,
    );
    if (!action) throw new ExtRefusal("unknown_action", "This action is not offered here.");
    const { directory, state, offered } = this.target(request, requested);
    const asOffered = offered.find((candidate) => candidate.id === action.id);
    if (asOffered?.disabled) throw new ExtRefusal("not_available", HOME_FOLDER_REFUSAL);
    if (!asOffered)
      throw new ExtRefusal("not_available", `${action.label} is not available for this item now.`);
    if (action.id === TRUST_ACTIONS.trust.id) {
      const asked = this.confirmation(request, directory, state, trustConfirmation);
      if (asked) return asked;
      await this.save(() => setPathTrusted(directory));
      return { reply: { outcome: "done", message: `Trusted ${state.key}.`, reload: true } };
    }
    const asked = this.confirmation(request, directory, state, untrustConfirmation);
    if (asked) return asked;
    await this.save(() => clearPathTrusted(directory));
    return { reply: { outcome: "done", message: `Stopped trusting ${state.key}.`, reload: true } };
  }

  /** A directory's actions are its list's; without one, the action is on the row's own folder. */
  private target(request: TrustActionRequest, directory: string | undefined): TrustTarget {
    if (directory !== undefined) {
      if (request.id !== undefined)
        throw new ExtRefusal("unknown_action", "This action is not offered here.");
      const state = readTrustState(directory);
      return { directory, state, offered: trustListActions(state) };
    }
    if (request.id === undefined)
      throw new ExtRefusal("needs_directory", "Choose a folder to change its trust.");
    const folder = trustFolder(rowFolder(request.id), readTrustState);
    return { directory: request.id, state: folder.state, offered: folderRow(folder).actions };
  }

  /** The confirmation a request needs, or nothing once its token is spent on the same facts. */
  private confirmation(
    request: TrustActionRequest,
    directory: string,
    state: TrustState,
    content: (state: TrustState) => ConfirmationContent,
  ): { reply: ExtActionReply } | undefined {
    const binding: ConfirmationBinding = {
      area: TRUST_AREA,
      action: request.action,
      directory,
      input: request.input,
      subject: { key: state.key, digest: state.review.digest },
    };
    if (request.confirm === undefined)
      return {
        reply: {
          outcome: "confirm",
          confirmation: this.confirmations.issue(binding, content(state)),
        },
      };
    this.confirmations.redeem(request.confirm, binding);
    return undefined;
  }

  private async save(write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch {
      throw new ExtStoreFailure("Saving failed.");
    }
  }
}

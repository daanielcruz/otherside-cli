import type { ExtAreaDeclaration } from "@/engine/extensions/types.ts";

export const TRUST_AREA = "trust";
export const TRUST_FOLDER_VIEW = "folder";

export const TRUST_AREA_DECLARATION: ExtAreaDeclaration = {
  id: TRUST_AREA,
  label: "Folder trust",
  description: "Whether a folder may apply what its own files carry: hooks, rules and approvals.",
  views: [{ id: TRUST_FOLDER_VIEW, label: "Folders" }],
  scopes: [
    {
      id: "user",
      label: "Your settings",
      description: "Each folder's trust is kept in your own settings.",
      needsDirectory: false,
      writable: false,
    },
    {
      id: "project",
      label: "Project",
      description: "Carried by the folder's own files, shared with the repository.",
      needsDirectory: true,
      writable: false,
    },
  ],
  search: false,
};

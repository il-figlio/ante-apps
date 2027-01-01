import type { AgentItemTools } from "../agent-app/model/agentItems";
import { listAntes } from "../antes/model/ante";
import { loadItemFolders, notifyItemsChanged, saveItemFolder } from "./items";
import { deleteNote, invalidateNotes } from "./notes";
import { loadNotesConfig } from "./notesConfig";

/** What the app CLI's items.* actions need from the running app. */
export const appItemTools: AgentItemTools = {
  folders: loadItemFolders,
  saveFolder: saveItemFolder,
  deleteItem: async (id, updatedAt) => {
    await deleteNote(id, updatedAt);
    invalidateNotes();
    notifyItemsChanged();
  },
  config: loadNotesConfig,
  agentIds: () => listAntes().map((ante) => ante.id),
};

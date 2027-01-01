import { projectKey } from "../../../shared/lib/paths";
import { clearProjectLogo } from "./projectLogos";
import { clearProjectChatBackground } from "./chatBackground";
import {
  clearProjectChatBackgroundSetting,
  rebaseProjectChatBackgroundSetting,
} from "./projectChatBackground";
import { normalizeProjectPath, sameProjectPath } from "./recents";
import { unsavedChats } from "../../sessions/model/unsavedChats";
import {
  archiveChats,
  deleteChats,
  listSessionsByProject,
} from "../../sessions/data/sessionStore";
import {
  clearTabGroupSettings,
  rebaseProjectTabGroupSettings,
} from "../../workspace/model/tabGroups";
import {
  rebaseProjectGroupAssignment,
  removeProjectGroupAssignment,
} from "./projectGroups";
import { rebaseSessionFolderSettings } from "../../sessions/model/sessionFolders";
import { clearProjectProviders, rebaseProjectProviders } from "../../sessions/model/projectProviders";
import {
  clearProjectSidebarTab,
  rebaseProjectSidebarTab,
} from "../../settings/model/projectSidebarTab";

/** Saved chats filed under this project, so the confirm prompt can count them. */
export async function projectSessionCount(path: string): Promise<number> {
  return (await projectChatIds(path).catch(() => unsavedIn(path))).size;
}

/** Chats of this project that have something unsaved, and may not be in the store at all. */
const unsavedIn = (path: string): Set<string> =>
  new Set(unsavedChats().filter((chat) => sameProjectPath(chat.cwd, path)).map((chat) => chat.id));

/** Every chat of this project, saved or not. Rejects when the saved ones cannot be listed. */
async function projectChatIds(path: string): Promise<Set<string>> {
  const saved = await listSessionsByProject(path);
  return new Set([...saved.map((session) => session.id), ...unsavedIn(path)]);
}

/** What happens to a removed project's saved conversations. */
export type ProjectSessionsChoice = "archive" | "keep" | "delete";

/** Options for removing a project from the rail. */
export type RemoveProjectOptions = {
  /** Drop the project and its data (Delete), rather than only archiving it. */
  purgeData: boolean;
  /** With `purgeData`: archive or keep conversations instead of deleting. Defaults to "delete". */
  sessions?: ProjectSessionsChoice;
  /** Removes worktrees and branches, after the last question about unsaved files. False: it failed, the project stays. */
  cleanUp?: () => Promise<boolean>;
};

/**
 * Everything we persist for a project: its saved chats plus its rail
 * appearance. Chats are deleted unless the caller chose to archive or keep
 * them; `sessionIds` adds open sessions that may not be listed in the store
 * yet. Rejects, and keeps the appearance, when a chat is left.
 */
export async function removeProjectData(
  path: string,
  options: { sessions?: ProjectSessionsChoice; sessionIds?: string[] } = {},
): Promise<void> {
  const normalized = normalizeProjectPath(path);
  const key = projectKey(normalized);
  const choice = options.sessions ?? "delete";
  if (choice === "archive") {
    await archiveChats([...(await projectChatIds(normalized)), ...(options.sessionIds ?? [])], normalized);
  } else if (choice === "delete") {
    // Deleting a lead lists the workers it had, which are the project's too.
    const done = new Set<string>();
    let due = new Set([...(await projectChatIds(normalized)), ...(options.sessionIds ?? [])]);
    while (due.size > 0) {
      // Not one that another window has moved to another project meanwhile.
      await deleteChats(due, normalized);
      for (const id of due) done.add(id);
      due = new Set([...(await projectChatIds(normalized))].filter((id) => !done.has(id)));
    }
  }
  // Drops the copied image from app data; the localStorage entry goes with it.
  await clearProjectLogo(key).catch(() => undefined);
  await clearProjectChatBackground(key).catch(() => undefined);
  clearProjectChatBackgroundSetting(key);
  clearTabGroupSettings(key);
  removeProjectGroupAssignment(normalized);
  clearProjectProviders(key);
  clearProjectSidebarTab(normalized);
}

/** Move local project settings after the filesystem resolver finds a rename. */
export function rebaseProjectData(from: string, to: string): void {
  const oldKey = projectKey(normalizeProjectPath(from));
  const newKey = projectKey(normalizeProjectPath(to));
  rebaseProjectTabGroupSettings(from, to);
  rebaseProjectGroupAssignment(from, to);
  rebaseProjectChatBackgroundSetting(oldKey, newKey);
  rebaseSessionFolderSettings(from, to);
  rebaseProjectProviders(oldKey, newKey);
  rebaseProjectSidebarTab(from, to);
}

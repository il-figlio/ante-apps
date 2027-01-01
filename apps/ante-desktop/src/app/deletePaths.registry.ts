/**
 * Every call that deletes a conversation, a file, a note, a folder of notes, an artifact or an automation, and what
 * stands between it and the loss. A new one fails deletePaths.lint.test.ts until it is listed here, with an answer.
 *  - asks        the person is asked in this file, before the call
 *  - caller      this only carries it out; its callers are listed themselves
 *  - agent       an agent's tool or the phone asked for it, under the rules for those
 *  - own         only what the app itself made and nobody wrote in, or an empty record
 *  - other       not a delete of the app's data, or no call at all
 * The other commands that stop or replace something are in docs/ante/log.md ("Everything that deletes").
 */
export type DeleteGuard = "asks" | "caller" | "agent" | "own" | "other";
/** File, what is called there, how often, and why that is right. */
export type DeletePath = readonly [file: string, callee: string, calls: number, guard: DeleteGuard, why: string];

const APP = "src/app/App.tsx";
export const DELETE_PATHS: readonly DeletePath[] = [
  [APP, "deleteSession", 4, "asks", "Inbox restart (InboxDiscussionPanel asks), Ante reset (ConfirmReset asks), a habit's old run"],
  [APP, "onRemoveHistorySession", 6, "asks", "asks itself; three callers asked before: several chats, an Ante, a worktree with its chats. Two archive"],
  [APP, "removeSessionRef.current", 1, "agent", "sessions.delete and sessions.archive of an agent's tool"],
  [APP, "removeProjectData", 1, "asks", "the project menu's dialog asks what becomes of the chats"],
  [APP, "discardRecord", 1, "own", "a chat with nothing left in it"],
  ["src/app/phone/phoneCommandHandler.ts", "onRemoveHistorySession", 1, "agent", "the phone asks on the phone"],
  ["src/app/shell/sidebar/Sidebar.tsx", "sessions.delete", 1, "asks", "a conversation on another machine"],
  ["src/features/agent-app/model/agentApp.ts", "sessions.delete", 2, "agent", "the tool and its name; asks outside the agent's projects"],
  ["src/features/agent-app/model/agentAppCatalog.ts", "sessions.delete", 1, "other", "the tool's description"],
  ["src/features/agent-app/model/agentChief.ts", "sessions.delete", 1, "other", "the tool's name"],
  ["src/features/agent-app/model/agentItems.ts", "deleteItem", 1, "agent", "the tool for notes"],
  ["src/features/artifacts/artifacts.ts", "artifacts_delete", 1, "caller", "deleteArtifact"],
  ["src/features/artifacts/ui/ArtifactPanel.tsx", "deleteArtifact", 1, "asks", "names the artifact"],
  ["src/features/automations/model/automations.ts", "automations_delete", 1, "caller", "deleteAutomation"],
  ["src/features/automations/ui/AutomationsView.tsx", "deleteAutomation", 1, "asks", "names the automation and its history"],
  ["src/features/connections/model/remoteCommands.ts", "delete_path", 1, "other", "a list of commands"],
  ["src/features/connections/ui/RemoteSession.tsx", "sessions.delete", 1, "own", "a conversation that was only a draft, which the person discards"],
  ["src/features/files/ui/FileTree.tsx", "deletePath", 1, "asks", "names the file and open files that are not saved; asks again where there is no Trash"],
  ["src/features/notes/appItemTools.ts", "deleteNote", 1, "agent", "the tool for notes"],
  ["src/features/notes/items.ts", "item_folders_delete", 1, "caller", "deleteItemFolder"],
  ["src/features/notes/noteImages.ts", "delete_path", 1, "own", "the temporary copy of a pasted picture"],
  ["src/features/notes/notes.ts", "notes_delete", 1, "caller", "deleteNote"],
  ["src/features/notes/ui/NotesView.tsx", "deleteItemFolder", 1, "asks", "what is in the folder moves up"],
  ["src/features/notes/ui/NotesView.tsx", "deleteNote", 1, "asks", "askDelete, again when the note changed meanwhile"],
  ["src/features/projects/model/projectData.ts", "deleteChats", 1, "caller", "removeProjectData"],
  ["src/features/sessions/data/sessionStore.ts", "deleteSession", 1, "caller", "deleteChats"],
  ["src/features/sessions/data/sessionStore.ts", "session_delete", 2, "caller", "deleteSession and discardDraftSessionRecord"],
  ["src/features/sessions/model/desktopToolCall.ts", "sessions.delete", 1, "other", "the tool's label"],
  ["src/features/sessions/model/refusedGuards.ts", "discardDraftSessionRecord", 1, "own", "a chat with nothing left in it"],
  ["src/features/sessions/model/sessionRemoval.ts", "deleteSession", 2, "caller", "onRemoveHistorySession"],
  ["src/platform/tauri/fs.ts", "delete_path", 1, "caller", "deletePath"],
  ["src/integrations/harness/providers/opencode/opencodeClient.ts", "deleteSession", 1, "own", "OpenCode's own copy for a title"],
  ["src/integrations/harness/providers/opencode/opencodeText.ts", "deleteSession", 1, "own", "OpenCode's own conversation for a text"],
];

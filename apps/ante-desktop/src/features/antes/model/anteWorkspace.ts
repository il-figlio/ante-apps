import { newSession, type HarnessId, type RuntimeMode, type Session } from "../../sessions/model/session";
import {
  closeLeaf,
  leafIds,
  newTab,
  type WorkspaceTab,
} from "../../workspace/model/layout";
import { workspaceTabCwd } from "../../workspace/model/workspaceTabGroups";
import { sameProjectPath } from "../../projects/model/recents";
import {
  findAnte,
  isAnteSession,
  isWorkspaceAgent,
  anteForSession,
  saveAnteSessionId,
} from "./ante";
import { isOpenInAnotherWindow } from "../../sessions/model/windowSessions";
import { modelCatalog } from "../../sessions/model/models";
import {
  loadAnteProviderDefaults,
  resolveStoredChoice,
} from "../../settings/model/anteProviderDefaults";
import { forgetAgentContext } from "./anteFiles";
import { forgetAnteRotation } from "./anteRotation";

const openingAntes = new Map<string, Promise<Session | undefined>>();

/**
 * Load the Ante's conversation without opening or replacing a workspace tab.
 * A new one starts with Auto permissions in the home folder: no single
 * project is its own.
 */
export function ensureAnteSession(
  anteId: string,
  host: {
    home(): Promise<string>;
    load(id: string): Promise<Session | null | undefined>;
    create(cwd: string): Session;
    add(session: Session): void;
  },
): Promise<Session | undefined> {
  const pending = openingAntes.get(anteId);
  if (pending) return pending;
  const opening = loadAnteSession(anteId, host).finally(() => {
    if (openingAntes.get(anteId) === opening) openingAntes.delete(anteId);
  });
  openingAntes.set(anteId, opening);
  return opening;
}

async function loadAnteSession(
  anteId: string,
  host: Parameters<typeof ensureAnteSession>[1],
): Promise<Session | undefined> {
  const ante = findAnte(anteId);
  if (!ante) return undefined;
  if (ante.sessionId) {
    const existing = await host.load(ante.sessionId);
    if (existing) return existing;
    // Another window has this conversation. A new one here would replace it.
    if (await isOpenInAnotherWindow(ante.sessionId)) return undefined;
  }
  const home = await host.home();
  // Removed while the home folder was looked up.
  if (!findAnte(anteId)) return undefined;
  const pick = resolveStoredChoice({
    anteId: anteId,
    isChief: isWorkspaceAgent(ante),
    settings: loadAnteProviderDefaults(),
    catalog: modelCatalog(),
  });
  const base = pick
    ? newSession(pick.provider as HarnessId, home, pick.model || undefined)
    : host.create(home);
  const session: Session = { ...base, runtimeMode: ANTE_SESSION_MODE };
  saveAnteSessionId(anteId, session.id);
  host.add(session);
  return session;
}

/**
 * The mode every Ante conversation is created in. A phone-origin turn never
 * runs in it: it is clamped per turn (turnRuntimeMode), and the phone
 * catalog publishes the session's real mode, this one until a session exists.
 */
export const ANTE_SESSION_MODE: RuntimeMode = "auto";

/** Reset only the Ante's chat, keeping its identity, habits and memory. */
export async function resetAnteSession(
  current: Session,
  host: {
    stop(id: string): Promise<Session | undefined>;
    remove(session: Session): Promise<void>;
    replace(session: Session): void;
  },
): Promise<Session> {
  const anteId = anteForSession(current.id)?.id;
  const stopped = (await host.stop(current.id)) ?? current;
  const fresh = newSession(
    stopped.harness,
    stopped.cwd,
    stopped.model,
    stopped.runtimeMode,
    stopped.modelSettings,
  );
  // A failed deletion must leave the original conversation selected.
  await host.remove(stopped);
  forgetAgentContext(current.id);
  forgetAnteRotation(current.id);
  if (anteId) saveAnteSessionId(anteId, fresh.id);
  host.replace(fresh);
  return fresh;
}

/** Migrate the earlier agent tabs into a separate view, keeping ordinary panes. */
export function detachAnteTabs(
  tabs: WorkspaceTab[],
  sessions: Session[],
  activeTabId: string,
  fallbackCwd: string,
  createSession: (cwd: string) => Session,
) {
  let changed = false;
  const removedProjects = new Set<string>();
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const agentViewId =
    activeTab && isAnteSession(activeTab.focusedId)
      ? activeTab.focusedId
      : undefined;
  const regularTabs: WorkspaceTab[] = [];
  for (const tab of tabs) {
    const agentIds = leafIds(tab.layout).filter(isAnteSession);
    if (agentIds.length === 0) {
      regularTabs.push(tab);
      continue;
    }
    changed = true;
    const cwd = workspaceTabCwd(tab, sessions) ?? fallbackCwd;
    let remaining: WorkspaceTab | null = tab;
    for (const id of agentIds) {
      if (remaining) remaining = closeLeaf(remaining, id);
    }
    if (remaining) regularTabs.push(remaining);
    else removedProjects.add(cwd);
  }
  if (!changed) return undefined;

  const addedSessions: Session[] = [];
  for (const cwd of removedProjects) {
    if (
      regularTabs.some((tab) => {
        const project = workspaceTabCwd(tab, sessions);
        return project && sameProjectPath(project, cwd);
      })
    )
      continue;
    const session = createSession(cwd);
    addedSessions.push(session);
    regularTabs.push(newTab(session.id));
  }
  const activeCwd = activeTab
    ? (workspaceTabCwd(activeTab, sessions) ?? fallbackCwd)
    : fallbackCwd;
  const allSessions = [...sessions, ...addedSessions];
  const nextActive =
    regularTabs.find((tab) => tab.id === activeTabId) ??
    regularTabs.find((tab) => {
      const cwd = workspaceTabCwd(tab, allSessions);
      return cwd && sameProjectPath(cwd, activeCwd);
    }) ??
    regularTabs[0];
  return {
    tabs: regularTabs,
    addedSessions,
    activeTabId: nextActive.id,
    agentViewId,
  };
}

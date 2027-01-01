import { useEffect, useSyncExternalStore } from "react";
import { Alert } from "react-native";

import { useConnection } from "@/features/connection/ConnectionProvider";
import { leaseFor, onHostClosed } from "@/features/connection/hostWrites";
import { listsAsked, onListed } from "@/features/connection/listings";
import {
  useDefaultModel,
  useDefaultRuntimeMode,
} from "@/features/settings/defaultModel";
import type { Harness, Project, SessionSummary } from "@/features/workspace/types";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";

import { capMode, DEFAULT_ACCESS, startMode } from "./access";
import { flushChanges, isChanging, queueChange, type ChangeKind } from "./choiceChanges";
import type { ModelPick, RuntimeMode } from "./types";

/** What the model picker set for a session, or for a new one in a project. */
type AccessPick = { mode: RuntimeMode };
type Picked = {
  model: { pick: ModelPick; name: string } | null;
  /** An object, so the same mode picked again is a new pick. */
  access: AccessPick | null;
  accounts: Partial<Record<Harness, string>>;
  /** How many of its changes the desktop has made: an Ante's chat reads its models again after each. */
  made?: number;
};

const NOTHING: Picked = { model: null, access: null, accounts: {} };
// Picks the desktop made, with the number of the last list asked for by then (listings.ts): shown
// until a list asked for after that one arrives that lists it, whatever it says, as the desktop may have
// changed it again since. A session's list is the workspace's; an Ante's, its own models.
const made = new WeakMap<object, number>();

// A session's picks are its own wherever it is opened from; a new session's are its project's.
// Under the pairing they were made in: pairing again starts with none.
const choiceScope = (
  desktop: string | undefined,
  projectId: string | undefined,
  sessionId?: string,
) => `${desktop}\n${leaseFor(desktop)?.epoch ?? ""}\n${sessionId ? `\n${sessionId}` : `${projectId}\n`}`;

// Held here rather than by the screen, so the picker, a route of its own over
// it, sets what the screen shows.
const picks = new Map<string, Picked>();
const listeners = new Set<() => void>();
onHostClosed((host) => {
  for (const scope of picks.keys()) if (scope.startsWith(`${host}\n`)) picks.delete(scope);
});
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const set = (scope: string, next: Partial<Picked>) => {
  picks.set(scope, { ...(picks.get(scope) ?? NOTHING), ...next });
  listeners.forEach((listener) => listener());
};
const usePicked = (scope: string) => useSyncExternalStore(subscribe, () => picks.get(scope) ?? NOTHING);
onListed((list, conversations) => {
  for (const [scope, picked] of picks) {
    // A session's scope ends in "\n\n<id>" (choiceScope).
    const [, , project, session] = scope.split("\n");
    if (project !== "" || !session || !conversations.includes(session)) continue;
    const retired: Partial<Picked> = {};
    for (const kind of ["model", "access"] as const) {
      const value = picked[kind];
      if (value && (made.get(value) ?? list) < list) retired[kind] = null;
    }
    if (Object.keys(retired).length) set(scope, retired);
  }
});

// A slider drag picks step after step; the desktop hears only where it stops.
const SETTLE_MS = 400;

const failed = (reason: unknown, refused: boolean) =>
  refused
    ? Alert.alert(
        "Could not change the session",
        reason instanceof Error ? reason.message : String(reason),
      )
    : Alert.alert(
        "Change not confirmed",
        "Ante could not confirm the change. It is sent again before your next message.",
      );

/** A session's access as its screens show it: the pick, else the desktop's. */
const shownAccess = (picked: Picked, session: SessionSummary | undefined) =>
  picked.access?.mode ?? session?.runtimeMode ?? DEFAULT_ACCESS;

/**
 * The access mode the phone shows for a conversation, as sent with a message
 * (`shownMode`): never above auto, as the phone caps it.
 */
export function useShownMode(conversationId: string | undefined): RuntimeMode {
  const { sessions } = useWorkspace();
  const desktop = useConnection().pairing?.desktop.fingerprint;
  const picked = usePicked(choiceScope(desktop, undefined, conversationId));
  const session = conversationId ? sessions.find((entry) => entry.id === conversationId) : undefined;
  return capMode(shownAccess(picked, session)) ?? DEFAULT_ACCESS;
}

/**
 * What a session, or a new one in the project, runs with: the picker's
 * choice, else the session's own, or for a new one this phone's defaults and
 * then the desktop's. Picks for a session go to the desktop as they're made.
 */
export function useSessionChoice(
  project: Project | undefined,
  sessionId: string | undefined,
) {
  const { sessions, configureSession, newCommandId } = useWorkspace();
  const desktop = useConnection().pairing?.desktop.fingerprint;
  const defaultModel = useDefaultModel();
  const defaultAccess = useDefaultRuntimeMode();
  const session = sessionId
    ? sessions.find((entry) => entry.id === sessionId)
    : undefined;
  const scope = choiceScope(desktop, project?.id, sessionId);
  const picked = usePicked(scope);

  // A new session starts on the phone's default model, if Providers set one.
  const chosen = picked.model ?? (sessionId ? null : defaultModel);
  const access = sessionId
    ? shownAccess(picked, session)
    : (picked.access?.mode ?? capMode(defaultAccess ?? project?.defaultRuntimeMode) ?? DEFAULT_ACCESS);

  const changeCallbacks = (kind: ChangeKind, value: object) => ({
    newId: newCommandId,
    onMade: (latest: boolean) => {
      if (!latest || picks.get(scope)?.[kind] !== value) return;
      // Shown until a list asked for from now on.
      made.set(value, listsAsked());
      set(scope, { made: (picks.get(scope)?.made ?? 0) + 1 });
    },
    // A refused change shows what the desktop has again, unless a newer pick replaced it.
    onRefused: () => {
      if (picks.get(scope)?.[kind] === value) set(scope, { [kind]: null });
    },
    onFailed: failed,
  });
  const pickModel = (pick: ModelPick, name: string) => {
    const value = { pick, name };
    set(scope, { model: value });
    if (!sessionId) return;
    queueChange(desktop, sessionId, "model", (id) => configureSession(sessionId, pick, id), {
      delayMs: SETTLE_MS,
      ...changeCallbacks("model", value),
    });
  };
  const pickAccess = (requested: RuntimeMode) => {
    // Never above auto, whatever asked.
    const value = { mode: capMode(requested) ?? DEFAULT_ACCESS };
    set(scope, { access: value });
    if (!sessionId) return;
    queueChange(desktop, sessionId, "access", (id) => configureSession(sessionId, { runtimeMode: value.mode }, id),
      changeCallbacks("access", value));
  };
  const pickAccount = (pick: ModelPick, name: string, accountId: string) => {
    // Account-owned provider threads stay with their original chat. Prepare a
    // new draft with the same model and permissions before opening it.
    const target = sessionId ? choiceScope(desktop, project?.id) : scope;
    set(target, {
      model: {
        pick: {
          harness: pick.harness,
          model: pick.model,
          modelSettings: pick.modelSettings,
        },
        name,
      },
      ...(sessionId ? { access: { mode: access } } : {}),
      accounts: {
        ...(picks.get(target)?.accounts ?? {}),
        [pick.harness]: accountId,
      },
    });
  };

  return {
    session,
    chosen,
    access,
    accounts: picked.accounts,
    /** The access picked here and still shown, if any. */
    accessPick: picked.access?.mode ?? null,
    made: picked.made ?? 0,
    /** A new session's mode: picked, else the lower of the project default and auto. Always sent. */
    startAccess: startMode(picked.access?.mode, defaultAccess, project?.defaultRuntimeMode),
    pickModel,
    pickAccess,
    pickAccount,
  };
}

/**
 * When a session's models are read again: once its pick gives way to what the
 * desktop lists, which says what it runs with now.
 */
export const catalogVersion = (chosen: { pick: ModelPick } | null, session: SessionSummary | undefined) =>
  chosen ? "picked" : session ? `${session.harness}\n${session.model}` : undefined;

/**
 * Forgets the picks for a session, or a new one in the project, once its
 * screen goes, so it opens again with nothing picked. A change still waiting
 * goes to the desktop at once, and its pick stays until a list asked for after
 * the desktop made it: it goes before the next message, so the screen must
 * show it.
 */
export function useForgetChoiceOnLeave(
  projectId: string,
  sessionId: string | undefined,
) {
  const desktop = useConnection().pairing?.desktop.fingerprint;
  const scope = choiceScope(desktop, projectId, sessionId);
  useEffect(
    () => () => {
      if (sessionId) flushChanges(desktop, sessionId);
      const picked = picks.get(scope);
      // Still on its way, or made but not in a list yet: it stays, as it is what the desktop has.
      const stays = (kind: ChangeKind) => !!sessionId && (isChanging(desktop, sessionId, kind) || made.has(picked?.[kind] ?? NOTHING));
      const model = stays("model") ? picked?.model : null;
      const access = stays("access") ? picked?.access : null;
      if (model || access) {
        picks.set(scope, { ...NOTHING, model: model ?? null, access: access ?? null });
        return;
      }
      picks.delete(scope);
    },
    [scope, desktop, sessionId],
  );
}

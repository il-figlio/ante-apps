import { PHONE_ANTE_PREFIX } from "../../shared/lib/desktopUpgrade";
import { isAnteCopy } from "../../features/sessions/model/refusedChats";
import type { MutableRefObject } from "react";
import type { AwaitedSubmit } from "../App";
import { afterSubmit } from "../../features/mobile/model/afterSubmit";
import { ProjectNotFoundError } from "../../features/projects/model/projectLocationError";
import { canContinueFromSaved } from "../../features/sessions/model/continueFromSaved";
import { recoverMobileUsage } from "../../features/mobile/model/mobileUsageLimit";
import { hasMobileAttachments, mobileAttachments } from "../../features/mobile/model/mobileAttachments";
import {
  applyMobileChoice,
  mobileWorkspaceChoice,
  mobileChoice,
  mobileNewSession,
  phoneMaySteer,
  mobileProjectId,
  mobileProjectPaths,
  mobileQuestionReply,
  questionIsAsShown,
} from "../../features/mobile/model/mobileWorkspace";
import { updateSessionState } from "../model/sessionState";
import { useWorkspaceSessionState } from "../../features/sessions/model/sessionStateStore";
import {
  phoneSafeHarness,
  TurnGrants,
  phoneMayAnswerQuestion,
  phoneMayConfigureMode,
  asShownMode,
  phoneCap,
} from "../../features/antes/model/turnOrigin";
import { phoneBaseContext } from "../../features/antes/model/phonePaths";
import { homeDir } from "../../platform/tauri/fs";
import type { UserQuestionReply } from "../../integrations/harness";
import {
  mergeModelSettings,
  resolveModel,
} from "../../features/sessions/model/models";
import {
  isRemoteProjectPath,
  loadRecents,
  loadPinnedProjects,
} from "../../features/projects/model/recents";
import {
  HARNESS_LABEL,
  newDefaultSession,
  type Attachment,
  type HarnessId,
  type RuntimeMode,
  type Session,
} from "../../features/sessions/model/session";
import {
  getSession,
  upsertSession,
} from "../../features/sessions/data/sessionStore";
import {
  isAnteSession,
  listAntes,
} from "../../features/antes/model/ante";
import { isHabitRun } from "../../features/antes/model/anteHabits";
import { ensureAnteSession } from "../../features/antes/model/anteWorkspace";
import { findActiveAnte } from "../../features/antes/model/anteMeta";
import { remoteSessionActions } from "../../features/connections/model/remoteSessionActions";
import { remoteProjectFor } from "../../features/connections/model/remoteProjects";



/** Everything the phone command handler reads from the App component. */
export type PhoneCommandDeps = {
  continueSessionFromSaved: (
    sessionId: string,
    prompt?: { text: string; attachments: Attachment[]; appRequestId?: string },
    phoneCommandId?: string,
    shownMode?: RuntimeMode,
  ) => Promise<boolean>;
  ensureOpenSessionRef: MutableRefObject<(sessionId: string) => Promise<Session | null>>;
  mobileUsageActions: MutableRefObject<{
    resume: (id: string, phoneTriggered?: boolean, commandId?: string) => Promise<boolean>;
    automatic: (id: string, enabled: boolean, phoneTriggered?: boolean, commandId?: string) => void;
  } | null>;
  mobileUsagePending: MutableRefObject<Set<string>>;
  onModelChange: (sessionId: string, harness: HarnessId, model: string, phoneAsked?: boolean) => void;
  onModelSettingsChange: (sessionId: string, modelSettings: Record<string, string>) => void;
  onQuestionInteraction: (sessionId: string, requestId: number) => void;
  onQuestionReply: (sessionId: string, requestId: number, reply: UserQuestionReply) => void;
  onRemoveHistorySession: (
    sessionId: string,
    mode: "archive" | "delete",
    skipDeleteConfirm?: boolean,
    origin?: "ui" | "cli",
  ) => Promise<boolean>;
  renameSession: (sessionId: string, displayTitle: string) => Promise<void>;
  onRuntimeModeChange: (sessionId: string, runtimeMode: RuntimeMode) => void;
  onStop: (sessionId: string, managed?: boolean) => unknown;
  sessionDefaults: Session | undefined;
  sessionsRef: WorkspaceSessionState["sessionsRef"];
  setSessions: WorkspaceSessionState["setSessions"];
  submitSessionRef: MutableRefObject<AwaitedSubmit>;
  turnGrants: MutableRefObject<TurnGrants>;
};
type WorkspaceSessionState = ReturnType<typeof useWorkspaceSessionState>;

/**
 * The desktop's handler for phone commands (session.start, conversation.send, session.cancel and
 * the other ledgered methods). Moved out of App.tsx unchanged; App passes in what it reads.
 */
export function createPhoneCommandHandler(read: () => PhoneCommandDeps) {
  return async (method: string, params: Record<string, unknown>, commandId: string) => {
    const { continueSessionFromSaved, ensureOpenSessionRef, mobileUsageActions, mobileUsagePending, onModelChange, onModelSettingsChange, onQuestionInteraction, onQuestionReply, onRemoveHistorySession, renameSession, onRuntimeModeChange, onStop, sessionDefaults, sessionsRef, setSessions, submitSessionRef, turnGrants } = read();
    const text = typeof params.text === "string" ? params.text.trim() : "";
    // A missing project rejects before submission. Its desktop error includes
    // the full path, so give the phone just the recovery step.
    let refusal: string | undefined;
    const rejected = (error: unknown) => {
      if (error instanceof ProjectNotFoundError)
        refusal = "Project folder not found. Reopen it in Ante Desktop, then try again.";
      return false;
    };
    if (
      (method === "session.start" || method === "conversation.send") &&
      ((!text &&
        !hasMobileAttachments(params.attachments) &&
        // "Continue in a new session…" may re-send the last prompt as it is.
        !(method === "conversation.send" && params.continueFromSaved === true)) ||
        text.length > 100_000)
    )
      throw new Error("Enter a message under 100,000 characters");
    if (method === "session.start") {
      const paths = [...loadRecents().map((project) => project.path), ...loadPinnedProjects(), ...listAntes().flatMap((ante) => ante.projects)];
      const cwd = paths.find((path) => mobileProjectId(path) === params.projectId);
      if (!cwd) throw new Error("Project is no longer available");
      // Remote (SSH) projects take no phone input: their turns carry no origin.
      if (isRemoteProjectPath(cwd)) throw new Error("This remote project can only be used from the desktop");
      const id = String(params.sessionId ?? "");
      if (!id) throw new Error("Missing mobile session ID");
      const existing = sessionsRef.current.find(current => current.id === id) ?? await getSession(id);
      // A request id the phone reuses names a session that already exists (possibly
      // archived, possibly full-access): acknowledge it, never send into it.
      if (existing) return { sessionId: id };
      // Staged before the session exists, so a bad file leaves nothing behind.
      const attachments = await mobileAttachments(params.attachments);
      const session = {
        ...applyMobileChoice(mobileNewSession(cwd, sessionDefaults?.runtimeMode), params),
        ...(await mobileWorkspaceChoice(cwd, params)),
      };
      // A phone may only use a harness whose permission contract is verified (G0).
      if (!phoneSafeHarness(session.harness))
        throw new Error("This agent can only be used from the desktop");
      // A placeholder title, so the first send seeds and generates one as the composer does.
      session.id = id;
      session.title = HARNESS_LABEL[session.harness];
      const added = !sessionsRef.current.some(current => current.id === id);
      if (added) updateSessionState(sessionsRef, setSessions, (current) => [...current, session]);
      // Rejects when the project is gone; nothing was sent then either.
      const started = await submitSessionRef.current(session.id, text, attachments, { appRequestId: commandId, origin: "phone", shownMode: asShownMode(session.runtimeMode) }).catch(rejected);
      if (!started) {
        // Nothing was sent: drop the placeholder, so a retry with this ID does not find an
        // `existing` session above and report a start that never happened (R5).
        if (added) updateSessionState(sessionsRef, setSessions, (current) => current.filter((item) => item.id !== id));
        if (refusal) throw new Error(refusal);
        throw new Error("Desktop could not start this session");
      }
      // Submitted: a failure from here on may leave the turn running (RC2-F1c).
      await afterSubmit(() => upsertSession(sessionsRef.current.find((current) => current.id === session.id) ?? session));
      return { sessionId: session.id };
    }
    const conversationId = String(params.conversationId ?? "");
    const ante = conversationId.startsWith(PHONE_ANTE_PREFIX) ? findActiveAnte(conversationId.slice(PHONE_ANTE_PREFIX.length)) : undefined;
    if (conversationId.startsWith(PHONE_ANTE_PREFIX) && !ante) throw new Error("Ante agent is no longer available");
    if (method === "session.rename") {
      // As the sidebar's rename, which also renames a session that isn't open.
      const title = typeof params.title === "string" ? params.title.trim() : "";
      if (!title || title.length > 200) throw new Error("Enter a title under 200 characters");
      if (ante) throw new Error("An Ante agent's conversation can't be renamed");
      const target = sessionsRef.current.find(current => current.id === conversationId) ?? await getSession(conversationId);
      if (!target || isRemoteProjectPath(target.cwd)) throw new Error("This session cannot be renamed from the phone");
      // Rejects as it is when nothing was changed, and as after the submit when the title is not saved yet.
      await renameSession(conversationId, title);
      return { sessionId: conversationId };
    }
    if (method === "session.delete" || method === "session.archive") {
      // As the CLI's delete and archive: no desktop dialogs, and the worktree stays.
      const mode = method === "session.archive" ? "archive" : "delete";
      const verb = mode === "archive" ? "archived" : "deleted";
      const target = ante ? undefined : await ensureOpenSessionRef.current(conversationId);
      if (!target || target.orchestrationLeadId || isAnteSession(target.id) || isHabitRun(target.id) || isRemoteProjectPath(target.cwd))
        throw new Error(`This session can't be ${verb} from the phone`);
      // A `false` answer removed nothing, and a rejection from the single removal call is coded
      // too: there is no step after it to wrap (RC4-F1).
      if (!(await onRemoveHistorySession(target.id, mode, true, "cli")))
        throw new Error(`Session could not be ${verb}; another session operation is in progress`);
      return { sessionId: target.id };
    }
    const anteSession = ante ? await ensureAnteSession(ante.id, {
      home: homeDir,
      load: ensureOpenSessionRef.current,
      create: (path) => newDefaultSession(path),
      add: (created) => updateSessionState(sessionsRef, setSessions, (current) => [...current, created]),
    }) : undefined;
    const sessionId = anteSession?.id ?? conversationId;
    const session = anteSession ?? await ensureOpenSessionRef.current(sessionId);
    if (!session) throw new Error("Session is no longer available");
    // Every phone method on a remote (SSH) session is refused: it carries no origin, no clamp.
    if (isRemoteProjectPath(session.cwd)) throw new Error("This remote session can only be used from the desktop");
    // A retry of a message this chat already has (the host checked that its input is the same) is acknowledged and
    // never sent again. Before the checks below: they are about new work, and the chat's access may have changed since.
    if (method === "conversation.send") {
      const held = sessionsRef.current.find((current) => current.id === session.id) ?? session;
      if (
        held.blocks.some((block) => block.appRequestId === commandId) ||
        held.queuedMessages?.some((message) => message.id === commandId)
      )
        return { sessionId: session.id };
    }
    if (
      ["conversation.send", "session.resumeUsage", "session.resumeUsageAtReset", "session.answerQuestion", "session.keepQuestionOpen"].includes(method) &&
      !phoneSafeHarness(session.harness)
    )
      throw new Error("This agent can only be used from the desktop");
    if ((method === "conversation.send" || method === "session.resumeUsage" || method === "session.resumeUsageAtReset")
      && !phoneMaySteer(sessionsRef.current.find((current) => current.id === session.id) ?? session))
      throw new Error("This session has full access; steer it on the desktop");
    if (method === "session.resumeUsage" || method === "session.resumeUsageAtReset") {
      // Only `options.resume` is wrapped (inside recoverMobileUsage); validation stays coded (RC4-F1).
      await recoverMobileUsage({
        session: sessionsRef.current.find((current) => current.id === session.id),
        token: params.token,
        automatic: method === "session.resumeUsageAtReset",
        enabled: params.enabled,
        pending: mobileUsagePending.current,
        resume: (id) => mobileUsageActions.current!.resume(id, true, commandId),
        setAutomatic: (id, enabled) => mobileUsageActions.current!.automatic(id, enabled, true, commandId),
      });
      return { sessionId: session.id };
    }
    if (method === "session.cancel") {
      // onStop issues the cancel and then runs more synchronous bookkeeping, so a throw anywhere in
      // it may follow a cancel that already went out: never "not run", or a second cancel could
      // stop a later turn (M2, D2). Cancel has no validation before its effect, so the whole call
      // is wrapped.
      await afterSubmit(async () => { await onStop(session.id); });
      return { sessionId: session.id };
    }
    if (method === "session.configure") {
      // The phone's model sheet, through the same paths as the composer's
      // pickers, so a provider switch hands off on the next send as here.
      const choice = mobileChoice(params);
      if (!phoneSafeHarness(choice.harness ?? session.harness))
        throw new Error("This agent can only be used from the desktop");
      // Configuring changes what the running turn is judged by; never while it runs,
      // and never a full-access session's (the grant, not the setting, rules a running turn).
      const configuring = sessionsRef.current.find((current) => current.id === session.id) ?? session;
      if (configuring.busy || !phoneMaySteer(configuring))
        throw new Error("This session is busy or has full access; change it on the desktop");
      // Lowering is fine; the phone never raises a session's standing mode above what it may run it in here.
      if (
        choice.runtimeMode &&
        !phoneMayConfigureMode(
          choice.runtimeMode,
          configuring.runtimeMode,
          phoneCap(configuring, {
            ...phoneBaseContext(),
            projectPaths: mobileProjectPaths(),
            isAnte: !!ante || isAnteSession(configuring.id) || isAnteCopy(configuring.id),
          }),
        )
      )
        throw new Error("This session's access can only be raised on the desktop");
      // The first change failing leaves nothing applied (coded); from the second on, a failure may
      // leave some of it applied (M2, RC4-F1).
      const changes: Array<() => void> = [];
      if (choice.harness && choice.model && (choice.harness !== session.harness || choice.model !== session.model))
        changes.push(() => onModelChange(session.id, choice.harness!, choice.model!, true));
      if (choice.modelSettings)
        changes.push(() => {
          const resolved = resolveModel(choice.harness ?? session.harness, choice.model ?? session.model);
          onModelSettingsChange(session.id, mergeModelSettings(resolved, choice.modelSettings!));
        });
      if (choice.runtimeMode) changes.push(() => onRuntimeModeChange(session.id, choice.runtimeMode!));
      const [firstChange, ...laterChanges] = changes;
      firstChange?.();
      if (laterChanges.length > 0)
        await afterSubmit(async () => {
          for (const change of laterChanges) change();
        });
      return { sessionId: session.id };
    }
    if (method === "session.answerQuestion" || method === "session.keepQuestionOpen") {
      // As the composer's question card; only the question still waiting,
      // read as it is now since opening the session may have taken a while.
      const live = sessionsRef.current.find((current) => current.id === session.id);
      if (!live || live.worktreeRemoved) throw new Error("Session is no longer available");
      // Answering decides what a running turn does next: never a full-access
      // session's, nor a turn above what the phone may use here (N5).
      if (
        live.runtimeMode?.trim().toLowerCase() === "full-access" ||
        !phoneMayAnswerQuestion(
          turnGrants.current.turnOf(live, isHabitRun(live.id)),
          phoneCap(live, {
            ...phoneBaseContext(),
            projectPaths: mobileProjectPaths(),
            isAnte: !!ante || isAnteSession(live.id) || isAnteCopy(live.id),
          }),
        )
      )
        throw new Error("This session runs above what the phone may steer; answer it on the desktop");
      const question = live.pendingQuestion;
      if (!question || question.requestId !== params.requestId)
        throw new Error("This question was already answered");
      if (!questionIsAsShown(params.asked, question))
        throw new Error("The question changed. Nothing was answered: look at it again.");
      if (method === "session.keepQuestionOpen") {
        // One call: its failure changed nothing (RC4-F1).
        onQuestionInteraction(live.id, question.requestId);
        return { sessionId: live.id };
      }
      // A remote session answers through its open tab; without one it would be dropped.
      if (remoteProjectFor(live.cwd) && !remoteSessionActions(live.id))
        throw new Error("Open this session on the desktop to answer it");
      const reply = mobileQuestionReply(params.reply, question);
      onQuestionReply(live.id, question.requestId, reply);
      return { sessionId: live.id };
    }
    if (method !== "conversation.send") throw new Error("Unsupported mobile command");
    const shownMode = asShownMode(params.shownMode);
    const attachments = await mobileAttachments(params.attachments);
    // The phone's "Continue in a new session with the saved conversation": only
    // when the provider could not resume and the saved conversation exists.
    if (params.continueFromSaved === true) {
      const live = sessionsRef.current.find((current) => current.id === session.id) ?? session;
      if (!canContinueFromSaved(live))
        throw new Error("There is no saved conversation to continue from, or the session is busy");
      if (
        !(await continueSessionFromSaved(
          session.id,
          text || attachments.length ? { text, attachments, appRequestId: commandId } : undefined,
          commandId,
          shownMode,
        ))
      )
        throw new Error("Desktop could not start the new session. Try again on the desktop.");
      await afterSubmit(() => upsertSession(sessionsRef.current.find(current => current.id === session.id) ?? session));
      return { sessionId: session.id, newSession: true };
    }
    // Mid-turn it steers or queues, as a message typed in the composer would.
    const accepted = await submitSessionRef.current(session.id, text, attachments, { appRequestId: commandId, followsUp: true, origin: "phone", shownMode }).catch(rejected);
    if (!accepted)
      throw new Error(refusal ?? "Desktop could not accept the message. Check this chat in Ante Desktop.");
    await afterSubmit(() => upsertSession(sessionsRef.current.find(current => current.id === session.id) ?? session));
    return { sessionId: session.id };
  };
}

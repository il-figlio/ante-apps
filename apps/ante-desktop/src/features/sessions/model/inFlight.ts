import { leafIds, newTab, type WorkspaceTab } from "../../workspace/model/layout";
import type { DockSide, ProjectTerminalDock } from "../../projects/model/projectTerminal";
import { cutTurnShort, lastTurnEnded, lastTurnUntaken } from "./cutShort";
import { turnToRetry } from "./interruptedRetry";
import { refusedChat } from "./refusedChats";
import { lastTurnIntent } from "./turnIntent";
import { sessionNeedsInput, type Session } from "./session";
import { stopStreaming } from "../../../integrations/harness/core/apply";
import type { ProjectReturnMemory } from "../../projects/model/projectReturn";

export const INTERRUPT_MESSAGE =
  "Turn interrupted when Ante Desktop quit.";

/** For a turn of the app's own that the agent never had. Nothing is offered: it was not on the screen. */
export const UNSENT_REPORT =
  "Ante Desktop quit before the agent read a message from the app. It is not sent again.";

/** Instead of it, when the agent never had the message. The transcript offers Retry with it. */
export const UNSENT_MESSAGE =
  "Ante Desktop quit before the agent answered this message. Retry sends it again.";

export { CONTINUE_PROMPT } from "./cutShort";

export type InFlightRef = {
  sessionId: string;
  cwd: string;
};

export type ResumedWorkspace = {
  sessions: Session[];
  tabs: WorkspaceTab[];
  activeTabId: string;
  projectCwd: string;
  projectTerminals?: ProjectTerminalDock[];
  projectReturnMemory?: ProjectReturnMemory;
  lastDockSide?: DockSide;
  /** The chats that go on by themselves, decided once, when they are restored (`continuesAlone`). */
  continues?: string[];
};

/** A turn or approval that would be lost if this webview died. */
export function isInFlightSession(session: Session): boolean {
  return (
    !session.worktreeRemoved && (!!session.busy || sessionNeedsInput(session))
  );
}

export function hasInFlightSessions(sessions: Session[]): boolean {
  return sessions.some(isInFlightSession);
}

/**
 * Busy chats in tab order, then parked ones still running after their tab closed.
 * Only persistable sessions can come back after a real quit.
 */
export function inFlightRefs(
  sessions: Session[],
  tabs: WorkspaceTab[],
): InFlightRef[] {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const seen = new Set<string>();
  const refs: InFlightRef[] = [];

  const push = (session: Session | undefined) => {
    if (!session || session.inboxAsk || seen.has(session.id)) return;
    if (!isInFlightSession(session) || !canResumeAfterQuit(session)) return;
    // Another window has the chat: its agent must not go on because a turn was cut short here.
    if (refusedChat(session.id)) return;
    seen.add(session.id);
    refs.push({ sessionId: session.id, cwd: session.cwd });
  };

  for (const tab of tabs) {
    for (const id of leafIds(tab.layout)) push(byId.get(id));
  }
  for (const session of sessions) push(session);
  return refs;
}

type OpenWork = { inFlight: number; unsaved: number; drafts?: number };

function unsavedText(count: number): string {
  return count === 1
    ? "1 file has unsaved changes, which will be lost."
    : `${count} files have unsaved changes, which will be lost.`;
}

/** `places`: chats, and forms such as a comment or an automation. */
export function unsentText(places: number): string {
  return `What you typed or attached in ${places === 1 ? "1 chat or form" : `${places} chats or forms`} was never sent or saved and will be lost.`;
}

/** `canAutoContinue`, in words. */
const RESUMES =
  "unless messages wait in its queue, it is an Inbox question, its agent had not started yet, or another window changed it.";

export function quitMessage({
  inFlight,
  unsaved,
  drafts = 0,
  silent = 0,
  relaunch = false,
}: OpenWork & { silent?: number; relaunch?: boolean }): string {
  const lines: string[] = [];
  if (inFlight === 1)
    lines.push(`1 chat is still running and will stop. When you reopen Ante Desktop, it goes on by itself ${RESUMES}`);
  else if (inFlight > 1)
    lines.push(`${inFlight} chats are still running and will stop. When you reopen Ante Desktop, each goes on by itself ${RESUMES}`);
  if (unsaved > 0) lines.push(unsavedText(unsaved));
  if (drafts > 0) lines.push(unsentText(drafts));
  if (silent > 0)
    lines.push(
      `${silent === 1 ? "1 window is" : `${silent} windows are`} not responding. Unsaved changes there will be lost.`,
    );
  lines.push(relaunch ? "Relaunch now?" : "Quit anyway?");
  return lines.join("\n\n");
}

export function closeWindowMessage({ inFlight, unsaved, drafts = 0 }: OpenWork): string {
  const lines: string[] = [];
  if (inFlight > 0) lines.push("Running chats in this window will stop.");
  if (unsaved > 0) lines.push(unsavedText(unsaved));
  if (drafts > 0) lines.push(unsentText(drafts));
  lines.push("Close this window? Other windows will stay open.");
  return lines.join("\n\n");
}

/**
 * Seal streams/tools and record that a real quit cut the turn short.
 * Idempotent for the current turn only — a later turn after Continue still
 * gets a fresh note. Matching any interrupt in the transcript would skip
 * resume on the second quit.
 */
export function markTurnInterrupted(session: Session): Session {
  const sealed = { ...sealOpenWork(stopStreaming(cutTurnShort(session))), busy: false };
  // Work that was no turn, such as `/compact`: there is nothing to go on with.
  if (lastBlockIs(sealed, INTERRUPT_MESSAGE, UNSENT_MESSAGE, UNSENT_REPORT) || lastTurnEnded(session)) return sealed;
  const unsent = lastTurnUntaken(cutTurnShort(session));
  const retry = unsent && turnToRetry(session) !== undefined;
  return {
    ...sealed,
    blocks: [
      ...sealed.blocks,
      {
        id: crypto.randomUUID(),
        role: "system",
        text: retry ? UNSENT_MESSAGE : unsent ? UNSENT_REPORT : INTERRUPT_MESSAGE,
        notice: "interrupt",
        ...(retry ? { interrupted: { reconnected: true } } : {}),
      },
    ],
  };
}

export function workspaceFromResumed(
  sessions: Session[],
): ResumedWorkspace | null {
  sessions = sessions.filter((session) => !session.inboxAsk);
  if (sessions.length === 0) return null;
  const tabs = sessions.map((session) => newTab(session.id));
  return {
    sessions,
    tabs,
    activeTabId: tabs[0].id,
    projectCwd: sessions[0].cwd,
  };
}

export function wasTurnInterrupted(session: Session): boolean {
  return lastBlockIs(session, INTERRUPT_MESSAGE, UNSENT_MESSAGE, UNSENT_REPORT);
}

/**
 * Provider thread exists, the quit note is still the last block, and the agent had the turn: a message it never had is
 * offered with Retry instead, since "Continue" would leave it out. When nobody can tell whether the turn was only to plan
 * (`lastTurnIntent`), the person decides.
 * A Continue (or any later user turn) appends after it, so this stays one-shot.
 */
export function canAutoContinue(session: Session): boolean {
  return (
    !session.worktreeRemoved &&
    !!session.providerSessionId &&
    !session.busy &&
    !session.queuedMessages?.length &&
    lastBlockIs(session, INTERRUPT_MESSAGE) &&
    !lastTurnUntaken(session) &&
    lastTurnIntent(session).sure
  );
}

/**
 * The restored chats that go on by themselves: their agent was working at the quit and nothing waits in their queue.
 * Asked once. A queue that the person empties later is no request to go on.
 */
export function continuesAlone(sessions: Session[], interrupted: ReadonlySet<string>): string[] {
  return sessions.filter((session) => interrupted.has(session.id) && canAutoContinue(session)).map((session) => session.id);
}

function lastBlockIs(session: Session, ...texts: string[]): boolean {
  const last = session.blocks[session.blocks.length - 1];
  return last?.role === "system" && texts.includes(last.text);
}

export function inFlightSnapshotKey(refs: InFlightRef[]): string {
  return refs.map((ref) => ref.sessionId).join("\n");
}

/**
 * Skip the first idle paint after boot so a restored snapshot is not wiped
 * before the turn is marked busy again. Once this process has seen a live
 * in-flight chat, an empty list is a real "turn finished" and should clear.
 */
export function shouldWriteInFlightSnapshot(
  key: string,
  refs: InFlightRef[],
  previousKey: string | null,
  sawInFlight: boolean,
): boolean {
  if (previousKey === key) return false;
  if (refs.length === 0 && !sawInFlight) return false;
  return true;
}

function canResumeAfterQuit(session: Session): boolean {
  return (
    !session.worktreeRemoved &&
    session.cwd !== "~" &&
    session.blocks.some((block) => block.role === "user")
  );
}

function sealOpenWork(session: Session): Session {
  return {
    ...session,
    busy: false,
    blocks: session.blocks.flatMap((block) => {
      if (block.role === "approval" && !block.approval?.decided) return [];
      if (!shouldCancelTool(block)) return [block];
      const { approval, ...rest } = block;
      return [
        {
          ...rest,
          streaming: false,
          tool: block.tool
            ? { ...block.tool, status: "cancelled" }
            : block.tool,
          ...(approval?.decided ? { approval } : {}),
        },
      ];
    }),
  };
}

function shouldCancelTool(block: Session["blocks"][number]): boolean {
  if (block.approval && !block.approval.decided) return true;
  if (!block.tool) return false;
  if (block.streaming) return true;
  const status = block.tool.status?.toLowerCase() ?? "";
  return (
    status === "in_progress" || status === "pending" || status === "running"
  );
}

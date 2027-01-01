import type { ApprovalDecision } from "../../../integrations/harness";
import type { Attachment, Block, Session } from "../../sessions/model/session";
import type { UserQuestionReply } from "../../sessions/model/userQuestion";
import { displayAttachments } from "../../sessions/model/attachments";
import { listActiveAntes } from "./anteMeta";
import { anteLook, anteState, type AnteStatus } from "./ante";
import { identityRects } from "@ante/identity";
import { anteIdentityFor } from "./anteIdentity";
import { sessionOutputs } from "../../sessions/model/sessionLineage";
import {
  launchedSessionState,
  anteSpawnedSessions,
  type LaunchedSessionView,
} from "./anteSpawnedSessions";

export const FLOATING_ANTE_CHANGED = "ante_chat_changed";
export const FLOATING_ANTE_REQUEST = "ante_chat_request";
export type FloatingAnteEntry = {
  id: string;
  name: string;
  mascot: string;
  color: string;
  sessionId: string | null;
  status: AnteStatus;
};
export type FloatingAnteView = {
  antes: FloatingAnteEntry[];
  anteId: string | null;
  session: Session | null;
  error: string | null;
  /** Status and outputs of the sessions this Ante launched, by id. */
  launched?: Record<string, LaunchedSessionView>;
};
export type FloatingAnteAction =
  | { kind: "open" }
  | { kind: "submit"; text: string; attachments: Attachment[] }
  | { kind: "stop" }
  | { kind: "create" }
  | { kind: "approval"; requestId: number; decision: ApprovalDecision }
  | { kind: "question"; requestId: number; reply: UserQuestionReply }
  | { kind: "questionInteraction"; requestId: number }
  | { kind: "reveal"; turnId?: string; archived?: Block[] }
  | { kind: "resumeQueue"; sessionId: string; messageIds: string[] }
  | { kind: "retryInterrupted" | "continueFromSaved" }
  | { kind: "openFile"; path: string }
  | { kind: "openArtifact"; id: string }
  /** The main window on the agent view with that launched session shown. */
  | { kind: "openSession"; sessionId: string; preview?: boolean }
  | { kind: "resume" };
export type FloatingAnteRequest = {
  id: number;
  anteId: string;
  action: FloatingAnteAction;
};

export function floatingAnteRoster(
  enabled: boolean,
  sessions: readonly Session[] = [],
): FloatingAnteEntry[] {
  return enabled
    ? listActiveAntes().map((ante) => {
        const session = sessions.find((s) => s.id === ante.sessionId);
        return {
          id: ante.id,
          ...anteLook(ante),
          sessionId: ante.sessionId ?? null,
          status: session ? anteState(session).status : "idle",
        };
      })
    : [];
}

/** Draw the same Ante identities in AppKit without a second set of mascot assets. */
export function floatingAnteMenuMascots(antes: FloatingAnteEntry[]) {
  return antes.map((ante) => ({
    anteId: ante.id,
    rects: identityRects({ ...anteIdentityFor(ante.id, { color: ante.color }), background: "none" }),
  }));
}

/** Blob URLs belong to their webview; send attachment bytes/paths instead. */
export function floatingAnteSession(session: Session): Session {
  return {
    ...session,
    blocks: session.blocks.map((block) =>
      block.attachments?.length
        ? { ...block, attachments: floatingAnteAttachments(block.attachments) }
        : block,
    ),
    queuedMessages: session.queuedMessages?.map((message) => ({
      ...message,
      attachments: floatingAnteAttachments(message.attachments),
    })),
  };
}

export function floatingAnteAttachments(
  attachments: Attachment[],
): Attachment[] {
  return displayAttachments(attachments).map(
    ({ previewUrl: _preview, ...file }) => file,
  );
}

export type FloatingAnteHost = {
  open(anteId: string): Promise<Session | undefined>;
  submit(
    sessionId: string,
    text: string,
    attachments: Attachment[],
  ): boolean | void;
  stop(sessionId: string): void;
  approval(
    sessionId: string,
    requestId: number,
    decision: ApprovalDecision,
  ): void;
  question(
    sessionId: string,
    requestId: number,
    reply: UserQuestionReply,
  ): void;
  questionInteraction(sessionId: string, requestId: number): void;
  reveal(anteId: string, turnId?: string, archived?: Block[]): Promise<void>;
  currentSession(anteId: string): Session | undefined;
  resumeQueue(sessionId: string): void;
  retryInterrupted(sessionId: string): void;
  continueFromSaved(sessionId: string): void;
  openFile(path: string): void | Promise<void>;
  openArtifact?(anteId: string, id: string): void | Promise<void>;
  /**
   * Reveal the main window on the Ante with a session it launched shown;
   * with `preview`, that session in the workspace with its preview open.
   */
  openSession?(
    anteId: string,
    sessionId: string,
    options?: { preview?: boolean },
  ): void | Promise<void>;
  resume(sessionId: string): void;
  /** Add an Ante and show it in place of the chat that asked. */
  create?(fromAnteId: string): Promise<void>;
};

/** Preparation may await disk; recheck the receipt before mutating a session. */
export async function deliverFloatingAnteRequest(
  request: FloatingAnteRequest,
  host: FloatingAnteHost,
  accept: () => Promise<boolean>,
): Promise<Session | undefined> {
  const action = request.action;
  if (action.kind === "resumeQueue") {
    // Opening could create a replacement chat. Resume only what was reviewed.
    if (!(await accept())) return undefined;
    const current = host.currentSession(request.anteId);
    if (
      !current || current.id !== action.sessionId || current.worktreeRemoved ||
      current.usageLimit || current.queueStatus !== "paused" ||
      !current.queuedMessages?.length || !Array.isArray(action.messageIds) ||
      current.queuedMessages.length !== action.messageIds.length ||
      current.queuedMessages.some((message, i) => message.id !== action.messageIds[i])
    ) throw new Error("The queue changed. Review the messages before resuming.");
    host.resumeQueue(current.id);
    return current;
  }
  const session = await host.open(request.anteId);
  if (!session) throw new Error("That Ante agent is no longer available.");
  if (!(await accept())) return undefined;
  switch (action.kind) {
    case "open":
      break;
    case "submit":
      if (host.submit(session.id, action.text, action.attachments) === false)
        throw new Error(
          "The message could not be sent. Try again in a moment.",
        );
      break;
    case "stop":
      host.stop(session.id);
      break;
    case "approval":
      host.approval(session.id, action.requestId, action.decision);
      break;
    case "question":
      host.question(session.id, action.requestId, action.reply);
      break;
    case "questionInteraction":
      host.questionInteraction(session.id, action.requestId);
      break;
    case "reveal":
      await host.reveal(request.anteId, action.turnId, action.archived);
      break;
    case "retryInterrupted":
    case "continueFromSaved":
      host[action.kind](session.id);
      break;
    case "openFile":
      await host.openFile(action.path);
      break;
    case "openArtifact":
      if (!host.openArtifact) throw new Error("Artifacts are unavailable.");
      await host.openArtifact(request.anteId, action.id);
      break;
    case "openSession":
      if (!host.openSession) throw new Error("Sessions cannot be opened here.");
      if (
        typeof action.sessionId !== "string" ||
        !/^[A-Za-z0-9_-]{1,512}$/.test(action.sessionId)
      )
        throw new Error("Unknown session.");
      await host.openSession(
        request.anteId,
        action.sessionId,
        action.preview === true ? { preview: true } : undefined,
      );
      break;
    case "resume":
      host.resume(session.id);
      break;
    case "create":
      if (!host.create) throw new Error("New Ante agents are unavailable here.");
      await host.create(request.anteId);
      break;
    default:
      throw new Error("Unknown chat action.");
  }
  return session;
}

/**
 * The floating chat's `launched`: each session the Ante's chat launched, with
 * its state, title and outputs where it is open in this window. One that is
 * not open cannot be running; it reads as done under its launch title.
 */
export function floatingAnteLaunched(
  ante: Session,
  sessions: readonly Session[],
): Record<string, LaunchedSessionView> | undefined {
  const launches = anteSpawnedSessions(ante.blocks);
  if (!launches.length) return undefined;
  const launched: Record<string, LaunchedSessionView> = {};
  for (const launch of launches) {
    const live = sessions.find((entry) => entry.id === launch.sessionId);
    launched[launch.sessionId] = live
      ? {
          state: launchedSessionState(live),
          title: live.title || launch.title,
          // Outputs settle with the session; skip them while it streams.
          ...(live.busy ? {} : { outputs: sessionOutputs(live) }),
        }
      : { state: "done", title: launch.title };
  }
  return launched;
}

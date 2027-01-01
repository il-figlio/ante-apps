import { storeItem } from "../../../shared/lib/storedChange";
import { invoke } from "@tauri-apps/api/core";
import { HARNESS_TITLE, sessionDisplayTitle, type Session } from "../../sessions/model/session";
import { loadSoundsEnabled, playCue } from "../../settings/model/sounds";
import {
  allowsProjectNotification,
  type NotificationSubject,
} from "./notificationPreferences";
import { anteReplyText } from "../../antes/model/anteReaction";
import { anteForSession, anteLook, listAntes } from "../../antes/model/ante";
import { launcherOf, type LineageAnte } from "../../sessions/model/sessionLineage";
import { projectKey, projectName } from "../../../shared/lib/paths";
import {
  loadTabGroupLabels,
  resolveTabGroupLabel,
} from "../../workspace/model/tabGroups";
import { knownNotificationProject } from "./notificationProjects";

const KEY = "ante-desktop.notifications";

/** Off until the user opts in; enabling asks the OS for permission. */
export const NOTIFICATIONS_DEFAULT = false;

export const NOTIFICATIONS_CHANGE_EVENT = "ante-desktop:notifications-change";

/** Rust emits this with the session id when a notification is clicked. */
export const NOTIFICATION_CLICK_EVENT = "ante-desktop:notification-click";

export type NotificationPermission =
  "prompt" | "granted" | "denied" | "unsupported";

export function loadNotificationsEnabled(): boolean {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw == null) return NOTIFICATIONS_DEFAULT;
    return raw === "1" || raw === "true";
  } catch {
    return NOTIFICATIONS_DEFAULT;
  }
}

export function saveNotificationsEnabled(value: boolean) {
  try {
    storeItem(KEY, value ? "1" : "0");
  } catch {
    // private mode / quota
  }
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<boolean>(NOTIFICATIONS_CHANGE_EVENT, { detail: value }),
  );
}

let permission: NotificationPermission = "prompt";

/** Last permission the OS reported; refreshed by the probes below. */
export function cachedNotificationPermission(): NotificationPermission {
  return permission;
}

export async function probeNotificationPermission(): Promise<NotificationPermission> {
  try {
    permission = await invoke<NotificationPermission>(
      "notification_permission",
    );
  } catch {
    permission = "unsupported";
  }
  return permission;
}

/** Shows the OS prompt when undecided; otherwise reports the current state. */
export async function requestNotificationPermission(): Promise<NotificationPermission> {
  try {
    permission = await invoke<NotificationPermission>(
      "request_notification_permission",
    );
  } catch {
    permission = "unsupported";
  }
  return permission;
}

export function openNotificationSettings(): Promise<void> {
  return invoke<void>("open_notification_settings");
}

/**
 * Tracked from Tauri's focus event rather than `document.hasFocus()`, which
 * WKWebView keeps reporting true after the window drops to the background.
 */
let windowFocused =
  typeof document !== "undefined" ? document.hasFocus() : true;

export function setWindowFocused(focused: boolean) {
  windowFocused = focused;
}

/**
 * A banner only earns its place while the user is looking elsewhere: another
 * app, or another session. The transcript already shows the change on the
 * session that is on screen.
 */
export function shouldNotify({
  enabled,
  permission,
  windowFocused,
  sessionVisible,
}: {
  enabled: boolean;
  permission: NotificationPermission;
  windowFocused: boolean;
  sessionVisible: boolean;
}): boolean {
  if (!enabled || (windowFocused && sessionVisible)) return false;
  return permission === "granted" || permission === "prompt";
}

export type InputNotificationEvent = {
  kind: "approval" | "question";
  requestId: number;
};
export type NotificationEvent = "finished" | InputNotificationEvent;

type PendingInputNotification = {
  session: Session;
  event: InputNotificationEvent;
};

/** Track each request, including a new request in an already-waiting session. */
export function pendingInputNotifications(
  sessions: Session[],
): Map<string, PendingInputNotification> {
  const pending = new Map<string, PendingInputNotification>();
  for (const session of sessions) {
    if (session.inboxAsk) continue;
    for (const block of session.blocks) {
      if (block.approval && !block.approval.decided) {
        pending.set(
          JSON.stringify([session.id, "approval", block.approval.requestId]),
          {
            session,
            event: { kind: "approval", requestId: block.approval.requestId },
          },
        );
      }
    }
    if (session.pendingQuestion) {
      pending.set(
        JSON.stringify([
          session.id,
          "question",
          session.pendingQuestion.requestId,
        ]),
        {
          session,
          event: {
            kind: "question",
            requestId: session.pendingQuestion.requestId,
          },
        },
      );
    }
  }
  return pending;
}

/**
 * Who and where, then what: the title names the agent and the state, the
 * subtitle names the session and its project, the body is the reply, the
 * approval or the question itself.
 */
export type NotificationText = {
  title: string;
  subtitle: string;
  body: string;
};

/** What the session alone cannot say: the Ante agent's name, the project's label. */
export type NotificationContext = {
  /** The agent's own name (an Ante's), in place of the provider's. */
  agent?: string;
  /** The project's label; absent for an Ante, which works across projects. */
  project?: string;
  /** Who started this session, when it was launched by another one that is not working now. */
  launchedBy?: string;
  /** How many sessions this one launched finished while it worked (their banners were folded into this one). */
  launched?: number;
};

const BODY_MAX = 240;
const SESSION_LABEL_MAX = 60;

const STATE_LABEL = {
  finished: "finished",
  approval: "needs approval",
  question: "has a question",
} as const;

/** The session's title, or, while it still has a placeholder, what it was asked. */
export function sessionLabel(session: Session): string {
  const title = sessionDisplayTitle(session.title, session.harness);
  if (title !== "New session") return title;
  const asked = session.blocks.find(
    (block) => block.role === "user" && !block.draft && block.text.trim(),
  );
  if (!asked) return title;
  const line = clip(asked.text);
  return line.length > SESSION_LABEL_MAX
    ? `${line.slice(0, SESSION_LABEL_MAX - 1)}…`
    : line;
}

/** The agent's name and the project's label for `session`, as the app shows them. */
export function notificationContext(
  session: Session,
  sessions: readonly Session[] = [],
  launched = 0,
): NotificationContext {
  const roll = launchRollUp(session, sessions);
  const launchedBy = roll.action === "named" ? roll.launcher : undefined;
  const ante = anteForSession(session.id);
  if (ante) return { agent: anteLook(ante).name, launchedBy, launched };
  const key = projectKey(session.cwd);
  const name = projectName(session.cwd);
  return {
    project: resolveTabGroupLabel(key, loadTabGroupLabels(), name),
    launchedBy,
    launched,
  };
}

/**
 * What a finished session does to the banners when another session launched it (an Ante's session, a worker of a lead,
 * a session started through the app CLI): `own` it has no launcher; `fold` its launcher is still working and will announce
 * when it is done, so this one stays quiet and is counted there; `named` the launcher is idle or gone, so the banner
 * says who started it.
 */
export type LaunchRollUp =
  | { action: "own" }
  | { action: "fold"; parentId: string }
  | { action: "named"; launcher: string };

export function launchRollUp(
  session: Session,
  sessions: readonly Session[],
  antes: readonly LineageAnte[] = listAntes().map((ante) => ({
    id: ante.id,
    sessionId: ante.sessionId,
    name: anteLook(ante).name,
  })),
): LaunchRollUp {
  const launcher = launcherOf(
    session.id,
    new Set(sessions.map((entry) => entry.id)),
    antes,
    session.orchestrationLeadId,
  );
  if (!launcher) return { action: "own" };
  const parent = sessions.find((entry) => entry.id === launcher.sessionId);
  if (parent?.busy) return { action: "fold", parentId: parent.id };
  const name =
    launcher.kind === "ante"
      ? launcher.name
      : parent
        ? sessionLabel(parent)
        : "another session";
  return { action: "named", launcher: name };
}

/** Folded sessions waiting for their launcher's banner, by launcher id. */
const foldedLaunches = new Map<string, number>();

/** The number of launched sessions that finished under `parentId` since it last announced; resets it. */
export function takeFoldedLaunches(parentId: string): number {
  const count = foldedLaunches.get(parentId) ?? 0;
  foldedLaunches.delete(parentId);
  return count;
}

export function notificationText(
  session: Session,
  event: NotificationEvent,
  context: NotificationContext = {},
): NotificationText {
  const harness = HARNESS_TITLE[session.harness];
  const agent = context.agent || harness;
  const state =
    event === "finished" ? STATE_LABEL.finished : STATE_LABEL[event.kind];
  const title = `${agent} ${state}`;
  const label = sessionLabel(session);
  const subtitle = [
    label,
    context.project,
    context.launchedBy ? `launched by ${context.launchedBy}` : undefined,
    context.launched
      ? `${context.launched} launched session${context.launched === 1 ? "" : "s"} finished`
      : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  if (event !== "finished") {
    if (event.kind === "question") {
      const question =
        session.pendingQuestion?.requestId === event.requestId
          ? session.pendingQuestion
          : undefined;
      const prompt = question?.title || question?.questions[0]?.prompt;
      return {
        title,
        subtitle,
        body: clip(prompt || `${agent} has a question for you`),
      };
    }
    const pending = session.blocks.find(
      (block) =>
        block.approval?.requestId === event.requestId &&
        !block.approval.decided,
    );
    const what = pending?.tool?.title || pending?.text;
    return {
      title,
      subtitle,
      body: clip(what ? `Approve: ${what}` : `${agent} needs your approval`),
    };
  }
  const reply = [...session.blocks]
    .reverse()
    .find((block) => block.role === "assistant" && block.text.trim());
  return {
    title,
    subtitle,
    body: clip((reply && anteReplyText(reply.text)) || `${agent} finished`),
  };
}

/** First paragraph, whitespace collapsed; macOS wraps and truncates the rest. */
function clip(text: string): string {
  const paragraph =
    text
      .split(/\n\s*\n/)
      .map((part) => part.replace(/\s+/g, " ").trim())
      .find((part) => part.length > 0) ?? "";
  return paragraph.length > BODY_MAX
    ? `${paragraph.slice(0, BODY_MAX - 1)}…`
    : paragraph;
}

/**
 * Sends the banner when policy allows. Resolves true once the OS accepted it
 * so callers can skip the in-app cue: the OS sound stands in for it. A
 * rejected dispatch resolves false so the cue still plays.
 */
export async function notifySession(
  session: Session,
  event: NotificationEvent,
  sessionVisible: boolean,
): Promise<boolean> {
  if (session.inboxAsk) return false;
  const occurredAt = Date.now();
  const project = knownNotificationProject(session.cwd);
  if (!project) return false;
  return notifyProjectSession(session, event, sessionVisible, {
    projectId: project.id,
    category: event === "finished" ? "agentFinished" : "agentInput",
    occurredAt,
  });
}

/** `sessions` are the open ones, so a session another one launched can find its launcher. */
export function announceSessionFinished(
  session: Session,
  sessionVisible: boolean,
  sessions: readonly Session[] = [],
): Promise<void> {
  return announceSession(session, "finished", sessionVisible, sessions);
}

export function announceSessionInput(
  session: Session,
  event: InputNotificationEvent,
  sessionVisible: boolean,
  sessions: readonly Session[] = [],
): Promise<void> {
  return announceSession(session, event, sessionVisible, sessions);
}

/** One policy decision covers both the OS banner and its in-app sound fallback. */
async function announceSession(
  session: Session,
  event: NotificationEvent,
  sessionVisible: boolean,
  sessions: readonly Session[],
): Promise<void> {
  if (session.inboxAsk) return;
  const occurredAt = Date.now();
  const project = knownNotificationProject(session.cwd);
  if (!project) return;
  const finished = event === "finished";
  let launched = 0;
  if (finished) {
    const roll = launchRollUp(session, sessions);
    if (roll.action === "fold") {
      // Its launcher is still working and says so when it is done. Input requests are never folded: someone has to answer.
      foldedLaunches.set(roll.parentId, (foldedLaunches.get(roll.parentId) ?? 0) + 1);
      return;
    }
    launched = takeFoldedLaunches(session.id);
  }
  const subject: NotificationSubject = {
    projectId: project.id,
    category: finished ? "agentFinished" : "agentInput",
    occurredAt,
  };
  const sent = await notifyProjectSession(
    session,
    event,
    sessionVisible,
    subject,
    notificationContext(session, sessions, launched),
  );
  if (!sent) playCue(finished ? "turnFinished" : "inputRequested", subject);
}

async function notifyProjectSession(
  session: Session,
  event: NotificationEvent,
  sessionVisible: boolean,
  subject: NotificationSubject,
  context: NotificationContext = notificationContext(session),
): Promise<boolean> {
  if (!allowsProjectNotification(subject)) return false;
  const decision = shouldNotify({
    enabled: loadNotificationsEnabled(),
    permission,
    windowFocused,
    sessionVisible,
  });
  if (!decision) return false;
  const { title, subtitle, body } = notificationText(session, event, context);
  try {
    await invoke("show_notification", {
      sessionId: session.id,
      title,
      subtitle,
      body,
      sound: loadSoundsEnabled(),
    });
    return true;
  } catch {
    return false;
  }
}

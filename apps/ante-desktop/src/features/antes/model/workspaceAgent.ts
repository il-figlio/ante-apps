import { storeItem } from "../../../shared/lib/storedChange";
import { pathKey, projectName } from "../../../shared/lib/paths";

/**
 * What the workspace agent is told about where the user is. The app keeps a
 * snapshot current; each of the agent's turns carries it only when it has
 * changed since the native session last saw it (the `planAgentContext` idea,
 * applied to a block that changes constantly instead of to a file).
 */
export type WorkspaceView =
  | "workspace"
  | "notes"
  | "inbox"
  | "search"
  | "automations"
  | "markets"
  | "settings"
  | "agent";

export type WorkspaceSessionBrief = {
  id: string;
  title: string;
  /** Project folder the session works in. */
  project?: string;
  busy: boolean;
};

/** The note, item or folder the user is looking at, if any. */
export type WorkspaceFocus = {
  kind: "note" | "item" | "folder";
  id?: string;
  title?: string;
  /** The folder the item sits in, or the folder itself when kind is folder. */
  folder?: string;
};

export type WorkspaceSnapshot = {
  /** Active project folder; absent with no project open. */
  project?: string;
  /** Other known projects, most recent first. */
  projects: string[];
  view: WorkspaceView;
  sessions: WorkspaceSessionBrief[];
  focus?: WorkspaceFocus;
};

const MAX_SESSIONS = 12;
const MAX_PROJECTS = 8;
const MAX_TITLE = 60;

const VIEW_LABEL: Record<WorkspaceView, string> = {
  workspace: "a session in the workspace",
  notes: "Notes",
  inbox: "Inbox",
  search: "Search",
  automations: "Automations",
  markets: "Markets",
  settings: "Settings",
  agent: "an Ante agent's chat",
};

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** Compact, deterministic text for a snapshot, so equal states compare equal. */
export function formatWorkspaceContext(snapshot: WorkspaceSnapshot): string {
  const lines: string[] = [];
  lines.push(
    snapshot.project
      ? `Active project: ${projectName(snapshot.project)} (${snapshot.project})`
      : "Active project: none",
  );
  const others = snapshot.projects
    .filter((path) => path !== snapshot.project)
    .slice(0, MAX_PROJECTS);
  if (others.length)
    lines.push(
      `Other projects: ${others.map((path) => `${projectName(path)} (${path})`).join("; ")}`,
    );
  lines.push(`Viewing: ${VIEW_LABEL[snapshot.view]}`);
  const { focus } = snapshot;
  if (focus) {
    const what = focus.kind === "folder" ? "folder" : focus.kind;
    const bits = [
      focus.title ? `"${clip(focus.title, MAX_TITLE)}"` : "(untitled)",
      focus.id ? `id ${focus.id}` : "",
      focus.kind !== "folder" && focus.folder ? `in folder ${focus.folder}` : "",
    ].filter(Boolean);
    lines.push(`Selected ${what}: ${bits.join(", ")}`);
  }
  if (snapshot.sessions.length) {
    const shown = snapshot.sessions.slice(0, MAX_SESSIONS);
    lines.push(
      `Open sessions (${snapshot.sessions.length}):`,
      ...shown.map(
        (s) =>
          `- ${s.id} "${clip(s.title || "Untitled", MAX_TITLE)}"${
            s.project ? ` [${projectName(s.project)}]` : ""
          }${s.busy ? " (busy)" : ""}`,
      ),
    );
    if (snapshot.sessions.length > shown.length)
      lines.push(`- …and ${snapshot.sessions.length - shown.length} more`);
  } else lines.push("Open sessions: none");
  return lines.join("\n");
}

/** The block a turn carries: marked as the app's, with its own heading. */
export function workspaceContextBlock(snapshot: WorkspaceSnapshot): string {
  return `<workspace_context>\nWhere the user is, as of this message (the app sends it when it changes):\n${formatWorkspaceContext(snapshot)}\n</workspace_context>`;
}

let current: WorkspaceSnapshot = { projects: [], view: "workspace", sessions: [] };
let focus: WorkspaceFocus | undefined;

/** The app calls this as the workspace changes; cheap, no rendering. */
export function setWorkspaceSnapshot(snapshot: Omit<WorkspaceSnapshot, "focus">) {
  const { focus: _ignored, ...rest } = snapshot as WorkspaceSnapshot;
  current = rest;
}

/** A view reports what is selected in it; pass undefined when it leaves. */
export function setWorkspaceFocus(next: WorkspaceFocus | undefined) {
  focus = next;
}

export function workspaceSnapshot(): WorkspaceSnapshot {
  return {
    ...current,
    ...(focus && current.view === "notes" ? { focus } : {}),
  };
}

const HANDED_KEY = "ante-desktop:workspace-context-handed";

type Handed = { provider?: string; text: string };

function readHanded(): Record<string, Handed> {
  try {
    const parsed = JSON.parse(localStorage.getItem(HANDED_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * The context block this turn must carry, or undefined when the native
 * session already has this exact state. A new or rotated native session
 * (different provider id) always gets it.
 */
export function planWorkspaceContext(
  sessionId: string,
  providerSessionId: string | undefined,
  snapshot: WorkspaceSnapshot = workspaceSnapshot(),
): { text: string; record: (providerSessionId?: string) => void } | undefined {
  const text = formatWorkspaceContext(snapshot);
  const handed = readHanded()[sessionId];
  const same =
    !!handed &&
    !!providerSessionId &&
    (handed.provider == null || handed.provider === providerSessionId) &&
    handed.text === text;
  if (same) return undefined;
  return {
    text: workspaceContextBlock(snapshot),
    record: (provider) => {
      const next = {
        ...readHanded(),
        [sessionId]: {
          ...((provider ?? providerSessionId)
            ? { provider: provider ?? providerSessionId }
            : {}),
          text,
        },
      };
      try {
        storeItem(HANDED_KEY, JSON.stringify(next));
      } catch {
        // Without the record the next turn resends it, which is safe.
      }
    },
  };
}

export const ASK_ANTE_EVENT = "ante-desktop:ask-ante";

/**
 * Open the workspace agent from anywhere (a view's "Ask Ante" button),
 * optionally saying what the user is looking at. The app listens for this.
 */
export function requestAskAnte(about?: WorkspaceFocus) {
  if (about) setWorkspaceFocus(about);
  window.dispatchEvent(new CustomEvent(ASK_ANTE_EVENT, { detail: about }));
}

/**
 * The workspace agent has no roster of its own: it sees every project the
 * user knows (rail, pinned, and any other agent's), worked out at call time
 * and never stored on its record. Order is kept; duplicates drop.
 */
export function workspaceAgentProjects(
  ...sources: readonly (readonly string[])[]
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of sources.flat()) {
    const key = pathKey(path);
    if (!path || seen.has(key)) continue;
    seen.add(key);
    out.push(path);
  }
  return out;
}

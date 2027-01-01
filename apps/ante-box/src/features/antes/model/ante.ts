import { projectKey, projectName } from "../../../shared/lib/paths";
import {
  loadTabGroupColors,
  loadTabGroupCustomColors,
  loadTabGroupLabels,
  loadTabGroupMascots,
  resolveTabGroupColor,
  resolveTabGroupLabel,
  resolveTabGroupMascot,
  TAB_GROUP_COLORS,
} from "../../workspace/model/tabGroups";
import {
  hasPendingApproval,
  type Block,
  type Session,
} from "../../sessions/model/session";
import {
  PROJECT_MASCOTS,
  projectMascot,
} from "../../projects/model/projectMascots";
import { removeAnteBackground } from "./anteBackground";

/** The project palette's colors, plus indigo for an Ante's ninth preset. */
export const ANTE_COLORS = [
  ...TAB_GROUP_COLORS.slice(1),
  "hsl(245 75% 65%)",
] as const;

/**
 * An Ante is a long-lived agent of its own: a name, a mascot and a color, one
 * conversation, and the projects it works on. It is not tied to any one of
 * them; it lives on the rail beside the projects and can be given more.
 */
export type Ante = {
  id: string;
  /** Its conversation; absent until it is first opened. */
  sessionId?: string;
  /** Replaces the mascot's own name. */
  name?: string;
  mascot: string;
  color: string;
  /** Project folders it works on, in the order they were added. */
  projects: string[];
  /** New sessions stay out of the project sidebar unless turned on. */
  showStartedSessionsInSidebar?: boolean;
  /** Files the sessions it starts into a sidebar folder named after it. */
  useSidebarFolders?: boolean;
  /** Superseded by SOUL.md; only read once, to seed it. */
  instructions?: string;
  /** The workspace's own Ante agent: created by the app, never deleted. */
  builtin?: boolean;
  /**
   * From when each project had its own Ante: the project whose agent folder
   * it inherits. The folder moves under its id the first time it is read.
   */
  legacyProject?: string;
};

const ROSTER_KEY = "ante-desktop:ante-roster";
export const ANTES_CHANGED = "ante-desktop:antes-changed";
export const HANDED_KEY = "ante-desktop:ante-handed";

/** Storage from when each project had one Ante, keyed by project. */
const LEGACY_AGENTS_KEY = "ante-desktop:antes";
const LEGACY_PROFILES_KEY = "ante-desktop:ante-profiles";
/** And from before Antes had their name. */
const LEGACY_KEYS: [string, string][] = [
  ["ante-desktop:project-agents", LEGACY_AGENTS_KEY],
  ["ante-desktop:project-agent-profiles", LEGACY_PROFILES_KEY],
  ["ante-desktop:project-agent-handed", HANDED_KEY],
];

function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : undefined;
  } catch {
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

let migrated = false;

/**
 * Turns each project's Ante into one of its own that works on that project,
 * keeping its conversation, name and look. One never claimed is dropped.
 */
export function migrateLegacyAnteStorage(): void {
  if (migrated) return;
  migrated = true;
  try {
    for (const [legacy, key] of LEGACY_KEYS) {
      const value = localStorage.getItem(legacy);
      if (value == null) continue;
      if (localStorage.getItem(key) == null) localStorage.setItem(key, value);
      localStorage.removeItem?.(legacy);
    }
    if (localStorage.getItem(ROSTER_KEY) != null) return;
    const agents = record(readJson(LEGACY_AGENTS_KEY));
    const profiles = record(readJson(LEGACY_PROFILES_KEY));
    const mascots = loadTabGroupMascots();
    const colors = loadTabGroupColors();
    const customColors = loadTabGroupCustomColors();
    const roster: Ante[] = [];
    for (const project of new Set([
      ...Object.keys(agents),
      ...Object.keys(profiles),
    ])) {
      const sessionId = agents[project];
      const profile = record(profiles[project]);
      if (typeof sessionId !== "string" && profile.claim !== "claimed")
        continue;
      const seed = projectName(project);
      roster.push({
        id: newAnteId(),
        ...(typeof sessionId === "string" ? { sessionId } : {}),
        ...(typeof profile.name === "string" && profile.name.trim()
          ? { name: profile.name }
          : {}),
        mascot: projectMascot(seed, resolveTabGroupMascot(project, mascots))
          .name,
        color: resolveTabGroupColor(project, colors, customColors, seed),
        projects: [project],
        ...(typeof profile.instructions === "string" &&
        profile.instructions.trim()
          ? { instructions: profile.instructions }
          : {}),
        legacyProject: project,
      });
    }
    localStorage.setItem(ROSTER_KEY, JSON.stringify(roster));
    localStorage.removeItem?.(LEGACY_AGENTS_KEY);
    localStorage.removeItem?.(LEGACY_PROFILES_KEY);
  } catch {
    // Storage unavailable: there is nothing to move either.
  }
}

function newAnteId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function parseAnte(value: unknown): Ante | undefined {
  const entry = record(value);
  if (typeof entry.id !== "string" || !/^[A-Za-z0-9-]+$/.test(entry.id))
    return undefined;
  const text = (key: string) =>
    typeof entry[key] === "string" ? (entry[key] as string) : undefined;
  const sessionId = text("sessionId");
  const name = text("name");
  const instructions = text("instructions");
  const legacyProject = text("legacyProject");
  return {
    id: entry.id,
    ...(entry.builtin === true ? { builtin: true } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(name ? { name } : {}),
    mascot: text("mascot") ?? PROJECT_MASCOTS[0].name,
    color: text("color") ?? TAB_GROUP_COLORS[1],
    projects: Array.isArray(entry.projects)
      ? entry.projects.filter(
          (path): path is string => typeof path === "string" && !!path,
        )
      : [],
    ...(typeof entry.showStartedSessionsInSidebar === "boolean"
      ? { showStartedSessionsInSidebar: entry.showStartedSessionsInSidebar }
      : {}),
    ...(entry.useSidebarFolders === true ? { useSidebarFolders: true } : {}),
    ...(instructions ? { instructions } : {}),
    ...(legacyProject ? { legacyProject } : {}),
  };
}

/** Every Ante, in the order the rail shows them. */
export function listAntes(): Ante[] {
  migrateLegacyAnteStorage();
  const parsed = readJson(ROSTER_KEY);
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry) => parseAnte(entry) ?? []);
}

function saveRoster(roster: readonly Ante[]): void {
  try {
    localStorage.setItem(ROSTER_KEY, JSON.stringify(roster));
  } catch {
    return;
  }
  window.dispatchEvent(new CustomEvent(ANTES_CHANGED));
}

export function findAnte(id: string): Ante | undefined {
  return listAntes().find((ante) => ante.id === id);
}

/** The Ante whose conversation this is. */
export function anteForSession(sessionId: string): Ante | undefined {
  return listAntes().find((ante) => ante.sessionId === sessionId);
}

export function isAnteSession(sessionId: string): boolean {
  return !!anteForSession(sessionId);
}

/**
 * The mascot and color the next Ante gets: ones the others are not using yet,
 * where any are left.
 */
export function nextAnteLook(
  roster: readonly Pick<Ante, "mascot" | "color">[] = listAntes(),
): { mascot: string; color: string } {
  const mascots = new Set(roster.map((ante) => ante.mascot));
  const colors = new Set(roster.map((ante) => ante.color));
  const palette = ANTE_COLORS;
  return {
    mascot: (
      PROJECT_MASCOTS.find((mascot) => !mascots.has(mascot.name)) ??
      PROJECT_MASCOTS[roster.length % PROJECT_MASCOTS.length]
    ).name,
    color:
      palette.find((color) => !colors.has(color)) ??
      palette[roster.length % palette.length],
  };
}

/** A new Ante with the next look, starting with the projects given, if any. */
export function createAnte(projects: readonly string[] = []): Ante {
  const roster = listAntes();
  const ante: Ante = {
    id: newAnteId(),
    ...nextAnteLook(roster),
    projects: uniqueProjects(projects),
  };
  saveRoster([...roster, ante]);
  return ante;
}

const OPEN_ANTE_KEY = "ante-desktop:open-ante";

/** The Ante whose conversation was open, so the next launch reopens it. */
export function loadOpenAnte(): string | undefined {
  try {
    return localStorage.getItem(OPEN_ANTE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

export function saveOpenAnte(anteId: string | undefined): void {
  try {
    if (anteId) localStorage.setItem(OPEN_ANTE_KEY, anteId);
    else localStorage.removeItem(OPEN_ANTE_KEY);
  } catch {
    // The next launch opens the workspace instead; harmless.
  }
}

function uniqueProjects(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  return paths.filter((path) => {
    const key = projectKey(path);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function updateAnte(
  id: string,
  change: (ante: Ante) => Ante,
): Ante | undefined {
  const roster = listAntes();
  const index = roster.findIndex((ante) => ante.id === id);
  if (index < 0) return undefined;
  const next = change(roster[index]);
  if (!next.name?.trim()) delete next.name;
  if (!next.instructions?.trim()) delete next.instructions;
  next.projects = uniqueProjects(next.projects);
  roster[index] = next;
  saveRoster(roster);
  return next;
}

/** The id of the workspace's built-in Ante agent. */
export const WORKSPACE_AGENT_ID = "ante-workspace";
export const WORKSPACE_AGENT_NAME = "Ante";
/** Antigma orange, the Ante mascot's color. */
export const WORKSPACE_AGENT_COLOR = "#EA5518";

export function isWorkspaceAgent(ante: Pick<Ante, "id" | "builtin">): boolean {
  return ante.builtin === true || ante.id === WORKSPACE_AGENT_ID;
}

/**
 * The workspace's own Ante agent, created on first launch and found again
 * after that. Safe to call on every launch: an existing roster gains it once,
 * at the top, and nothing already there is touched. It is not tied to a
 * project; it sees all of them.
 */
export function ensureWorkspaceAgent(): Ante {
  const roster = listAntes();
  const existing = roster.find(isWorkspaceAgent);
  if (existing) {
    if (existing.builtin) return existing;
    return (
      updateAnte(existing.id, (ante) => ({ ...ante, builtin: true })) ??
      existing
    );
  }
  const ante: Ante = {
    id: WORKSPACE_AGENT_ID,
    builtin: true,
    mascot: "invader",
    color: WORKSPACE_AGENT_COLOR,
    projects: [],
  };
  saveRoster([ante, ...roster]);
  return ante;
}

/**
 * Forgets the Ante and its background. Its folder of files stays on disk.
 * The workspace agent is not removable.
 */
export function removeAnte(id: string): void {
  if (findAnte(id) && isWorkspaceAgent(findAnte(id)!)) return;
  removeAnteBackground(id);
  saveRoster(listAntes().filter((ante) => ante.id !== id));
}

/**
 * Puts the given Antes in this order. Given only some, as a project's list
 * is, they swap among their own places and the rest stay where they are.
 */
export function reorderAntes(ids: readonly string[]): void {
  const roster = listAntes();
  const byId = new Map(roster.map((ante) => [ante.id, ante]));
  const ordered = ids.flatMap((id) => byId.get(id) ?? []);
  const moved = new Set(ordered.map((ante) => ante.id));
  let next = 0;
  saveRoster(
    roster.map((ante) => (moved.has(ante.id) ? ordered[next++]! : ante)),
  );
}

export function saveAnteSessionId(anteId: string, sessionId: string): void {
  updateAnte(anteId, (ante) => ({ ...ante, sessionId }));
}

export function saveAnteName(anteId: string, name: string): void {
  updateAnte(anteId, (ante) => ({ ...ante, name }));
}

export function addAnteProject(anteId: string, path: string): void {
  updateAnte(anteId, (ante) => ({
    ...ante,
    projects: [...ante.projects, path],
  }));
}

export function removeAnteProject(anteId: string, path: string): void {
  const key = projectKey(path);
  updateAnte(anteId, (ante) => ({
    ...ante,
    projects: ante.projects.filter((project) => projectKey(project) !== key),
  }));
}

/** Whether the Ante has been given this project. */
export function anteWorksOn(ante: Pick<Ante, "projects">, path: string) {
  const key = projectKey(path);
  return ante.projects.some((project) => projectKey(project) === key);
}

export function subscribeAntes(onChange: () => void): () => void {
  window.addEventListener(ANTES_CHANGED, onChange);
  return () => window.removeEventListener(ANTES_CHANGED, onChange);
}

/**
 * Snapshot for `useSyncExternalStore`; stable while storage is unchanged.
 * Project labels are part of it, since an Ante's look names its projects.
 */
export function antesSnapshot(): string {
  migrateLegacyAnteStorage();
  try {
    // The chief's per-Ante data (archived) is part of what the roster shows.
    return `${localStorage.getItem(ROSTER_KEY) ?? ""}|${JSON.stringify(
      loadTabGroupLabels(),
    )}|${localStorage.getItem("ante:ante-meta") ?? ""}`;
  } catch {
    return "";
  }
}

/** Mascots whose Ante name is shorter than the mascot's. */
const ANTE_NAME: Record<string, string> = { mushroom: "Shroom" };

/** The name an Ante goes by until the user names it: "AnteCrab", "AnteShroom". */
export function defaultAnteName(mascot: string): string {
  return `Ante${ANTE_NAME[mascot] ?? mascot.charAt(0).toUpperCase() + mascot.slice(1)}`;
}

/** One project an Ante works on, as the rail labels it. */
export type AnteProject = { path: string; name: string };

export type AnteLook = {
  /** The workspace's built-in agent, which sees every project. */
  builtin?: boolean;
  /** The user's name for it, or its default: "AnteInvader", "AnteGhost". */
  name: string;
  mascot: string;
  color: string;
  projects: AnteProject[];
};

/** How an Ante looks, and the projects it works on by their rail labels. */
export function anteLook(ante: Ante): AnteLook {
  const labels = loadTabGroupLabels();
  return {
    ...(isWorkspaceAgent(ante) ? { builtin: true } : {}),
    name:
      ante.name?.trim() ||
      (isWorkspaceAgent(ante)
        ? WORKSPACE_AGENT_NAME
        : defaultAnteName(ante.mascot)),
    mascot: ante.mascot,
    color: ante.color,
    projects: ante.projects.map((path) => ({
      path,
      name: resolveTabGroupLabel(projectKey(path), labels, projectName(path)),
    })),
  };
}

/** Its projects as a phrase: "app", "app and site", "app, site and api". */
export function anteProjectsPhrase(projects: readonly AnteProject[]): string {
  const names = projects.map((project) => project.name);
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Plain one-line take on a step's title, for the Ante's status. */
function plainLine(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:#{1,6}|>)\s*/gm, "")
    .replace(/[`*_]/g, "")
    .replace(/^\s*[-\d.]+\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** What the agent is doing right now, as the Antes roster shows it. */
export type AnteStatus = "working" | "needs-you" | "idle";

export type AnteState = {
  status: AnteStatus;
  /** Short present-tense note while working or waiting. */
  activity?: string;
};

export const ANTE_STATUS_LABEL: Record<AnteStatus, string> = {
  working: "Working",
  "needs-you": "Needs you",
  idle: "Idle",
};

/** The agent's state, with the step it is on or the call it is waiting for. */
export function anteState(
  session: Pick<
    Session,
    "blocks" | "busy" | "pendingQuestion" | "worktreeRemoved" | "usageLimit"
  >,
): AnteState {
  const { blocks, pendingQuestion: question } = session;
  if (!session.worktreeRemoved && question) {
    return {
      status: "needs-you",
      activity: question.title?.trim() || question.questions[0]?.prompt.trim(),
    };
  }
  if (!session.worktreeRemoved && hasPendingApproval(blocks)) {
    const approval = latest(
      blocks,
      (block) => !!block.approval && !block.approval.decided,
    );
    return {
      status: "needs-you",
      activity: approval?.tool?.title
        ? `Approve ${plainLine(approval.tool.title)}`
        : "Waiting for approval",
    };
  }
  if (!session.worktreeRemoved && session.usageLimit) {
    return { status: "needs-you", activity: "Usage limit reached" };
  }
  if (!session.busy) return { status: "idle" };
  const last = blocks[blocks.length - 1];
  if (last?.role === "assistant" && !last.tool && last.streaming) {
    return { status: "working", activity: "Writing a reply" };
  }
  // Only a step from the current turn says what it is doing now.
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.role === "user") break;
    if (block.tool?.title) {
      return { status: "working", activity: plainLine(block.tool.title) };
    }
  }
  return { status: "working", activity: "Thinking" };
}

function latest(
  blocks: readonly Block[],
  match: (block: Block) => boolean,
): Block | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (match(blocks[i])) return blocks[i];
  }
  return undefined;
}

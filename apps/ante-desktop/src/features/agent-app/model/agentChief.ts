import {
  appendAudit,
  claimApproval,
  finishApproval,
  getApproval,
  onApprovalDecided,
  raiseAttention,
  recoverApprovals,
  requestApproval,
  type ApprovalCall,
  type ApprovalContent,
  type AttentionKind,
  type OperatorOrigin,
} from "../../mobile/model/operatorLink";
import { deviceOfTurn, readsAsJson, visible } from "../../mobile/model/phoneToolApprovals";
import { BUILT_IN_CATALOG } from "./agentAppCatalog";
import { redactSecrets, removeMemoryEntry, topicName } from "../../antes/model/anteMemory";
import { chiefMemoryNamespace } from "../../antes/model/chiefAnte";
import {
  HABITS_MAX,
  habitSchedule,
  habitScheduleLabel,
  newHabit,
  nextHabitRunAt,
  type Habit,
} from "../../antes/model/anteHabits";
import { AnteFileConflict } from "../../antes/model/anteFiles";
import {
  asShownMode,
  cwdInsideProject,
  exceedsPhoneMode,
  phoneSafeHarness,
  phoneTurnMode,
  shownModeOf,
  withinShown,
  type PhoneTurnContext,
  type TurnOrigin,
} from "../../antes/model/turnOrigin";
import { phoneBaseContext } from "../../antes/model/phonePaths";
import { RUNTIME_MODES, type RuntimeMode, type Session } from "../../sessions/model/session";
import { isAnteCopy } from "../../sessions/model/refusedChats";
import { loadSessionFolders } from "../../sessions/model/sessionFolders";
import {
  automationScheduleLabel,
  listAutomations,
  type Automation,
} from "../../automations/model/automations";
import type { QuickLaunch } from "../../quick-composer/model/quickComposer";
import type { AgentAppHost } from "./agentApp";

/**
 * Chief-only actions and the phone-origin clamps (OPERATOR_LINK_CONTRACT.md,
 * "Chief Ante tools" and the hard limits).
 */

/** Actions only the chief Ante may call. */
export function isChiefAction(action: string): boolean {
  return (
    action.startsWith("antes.") ||
    action.startsWith("chief.memory.") ||
    action === "attention.raise"
  );
}

/** Whether the session is the chief's own conversation or one of its habit runs. */
export function isChiefSession(source: Session, host: AgentAppHost): boolean {
  const chief = host.chiefAnteId?.();
  return !!chief && host.anteOf?.(source.id)?.id === chief;
}

export const CHIEF_ONLY_REFUSAL = (action: string) =>
  `${action} is available only to the chief Ante.`;

export const ATTENTION_KINDS: readonly AttentionKind[] = ["needs-you", "finished", "error", "info"];

const anteIdOf = (source: Session, host: AgentAppHost) =>
  host.anteOf?.(source.id)?.id ?? source.id;

export function auditAction(
  source: Session,
  host: AgentAppHost,
  action: string,
  outcome: "ok" | "refused" | "queued" | "error",
  note?: string,
): void {
  appendAudit({
    origin: (host.turnOrigin?.(source.id) ?? "phone") as OperatorOrigin,
    anteId: anteIdOf(source, host),
    action,
    outcome,
    ...(note ? { note } : {}),
  });
}

// ---------------------------------------------------------------------------
// Phone-origin clamps (default-deny)

export type PhoneVerdict =
  | { allow: true }
  | {
      allow: false;
      phoneMayDecide: boolean;
      summary: string;
      /** Refused outright: nothing is queued (the target does not exist). */
      refuse?: boolean;
    };

/**
 * The words of an action name: split on anything that is not a letter or a
 * digit and on camelCase boundaries ("createPR" is create, pr). The Rust side
 * (`operator::action_words`) does exactly the same; phoneClassification.json
 * pins the two together.
 */
export function actionWords(action: string): string[] {
  const chars = [...action];
  const words: string[] = [];
  let current = "";
  const isUpper = (c: string | undefined) => !!c && c >= "A" && c <= "Z";
  const isLower = (c: string | undefined) => !!c && c >= "a" && c <= "z";
  const isAlnum = (c: string) => /^[A-Za-z0-9]$/.test(c);
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (!isAlnum(c)) {
      if (current) words.push(current);
      current = "";
      continue;
    }
    if (isUpper(c) && current) {
      const previous = chars[i - 1];
      if (!isUpper(previous) || isLower(chars[i + 1])) {
        words.push(current);
        current = "";
      }
    }
    current += c.toLowerCase();
  }
  if (current) words.push(current);
  return words;
}

const HARD_WORDS = new Set(["delete", "remove", "destroy", "purge", "push", "pr", "sync", "fullaccess"]);
/** Long tokens that also count when they run together ("deleteBranch" in a name the splitter missed). */
const HARD_RUNS = ["delete", "remove", "destroy", "purge", "push", "sync", "fullaccess", "pullrequest", "createpr", "openpr"];

/** Delete, push, open a PR, sync, full access: never from the phone, in any namespace. */
export function hardLimitAction(action: string): boolean {
  const words = actionWords(action);
  if (words.some((word) => HARD_WORDS.has(word))) return true;
  if (words.some((word, i) => (word === "full" && words[i + 1] === "access") || (word === "pull" && words[i + 1] === "request")))
    return true;
  const run = words.join("");
  return HARD_RUNS.some((token) => run.includes(token));
}

/** Runs of habits and automations, and new worktrees, are the desktop's alone. */
const DESKTOP_ONLY_ACTIONS: ReadonlySet<string> = new Set([
  "habits.run",
  "habits.add",
  "habits.update",
  "automations.run",
  "automations.setEnabled",
  "worktrees.create",
  "soul.update",
  "antes.create",
  // Memory is injected into later runs, full-access habit runs included.
  "memory.add",
  "memory.replace",
  "chief.memory.add",
  "chief.memory.replace",
  // Drives the signed-in browser and Mac apps. Listing the tools starts the
  // session's ui-harness worker, so it waits for the desktop like a call does.
  "browse.call",
  "browse.tools",
]);

/** The mutating actions a phone-origin turn may take without asking. */
const PHONE_ALLOWED_ACTIONS: ReadonlySet<string> = new Set([
  "items.create",
  "items.update",
  "notes.write",
  "chat.card",
  "views.open",
  "sessions.start",
  "sessions.send",
  "attention.raise",
]);

const CATALOG = new Map(BUILT_IN_CATALOG.map((entry) => [entry.name, entry]));

export type ActionClass = "allow" | "approve" | "desktop";

/**
 * What a phone-origin turn may do with an action, before looking at its input.
 * Default-deny: a read-only action is allowed, so is the explicit allow-list;
 * every other mutating action waits for an approval the phone may give; every
 * destructive action, hard-limit name, run of a habit or automation, and every
 * action not in the built-in catalog (plugin commands included) waits for the
 * desktop. The Rust twin is `operator::classify_action`.
 */
export function classifyAction(action: string): ActionClass {
  if (hardLimitAction(action) || DESKTOP_ONLY_ACTIONS.has(action)) return "desktop";
  const entry = CATALOG.get(action);
  if (!entry || entry.destructive) return "desktop";
  if (!entry.mutates || PHONE_ALLOWED_ACTIONS.has(action)) return "allow";
  return "approve";
}

/** The modes a phone-origin turn may start or drive: up to auto (mirrors PHONE_RUNTIME_MODES). */
const phoneMode = (mode: unknown) => !exceedsPhoneMode(mode);
const knownMode = (mode: unknown) => RUNTIME_MODES.includes(mode as never);

/** The workspace project list and whether the session is an Ante's, for the phone mode cap. */
export function phoneContext(source: Session, host: AgentAppHost, ante = host.isAnte(source.id) || !!host.anteOf?.(source.id) || isAnteCopy(source.id)): PhoneTurnContext {
  // `home` and the real-path lookup are required of every project check (a project
  // at or above home never counts); unknown fails closed inside cwdInsideProject.
  return { ...phoneBaseContext(), projectPaths: host.projectPaths?.() ?? [], isAnte: ante, shownMode: host.phoneCall ? host.phoneCall.shownMode : shownModeOf(source) };
}

const startProject = (source: Session, input: Record<string, unknown>) =>
  typeof input.project === "string" && input.project ? input.project : source.cwd;

/** The mode a phone-origin session start gets by default: the cap for the project it starts in. */
export function phoneStartMode(source: Session, input: Record<string, unknown>, host: AgentAppHost) {
  return phoneTurnMode(
    {
      runtimeMode: source.runtimeMode,
      cwd: startProject(source, input),
      harness: (input.harness ?? source.harness) as Session["harness"],
    },
    phoneContext(source, host, false),
  );
}

/**
 * A phone-origin start with the mode it will run in: never above what the phone showed for the calling turn, also when
 * the agent names a mode. Full access stays as asked, since only the desktop can allow it, and then it runs so.
 */
export function phoneStartInput(source: Session, input: Record<string, unknown>, host: AgentAppHost): Record<string, unknown> {
  const asked = input.runtimeMode;
  if (asked === undefined) return { ...input, runtimeMode: phoneStartMode(source, input, host) };
  if (!knownMode(asked) || !phoneMode(asked)) return input;
  return { ...input, runtimeMode: withinShown(asked as RuntimeMode, phoneContext(source, host, false).shownMode) };
}

type Denied = Extract<PhoneVerdict, { allow: false }>;
const desktopOnly = (summary: string): Denied => ({ allow: false, phoneMayDecide: false, summary });
const askPhone = (summary: string): Denied => ({ allow: false, phoneMayDecide: true, summary });

/**
 * What a turn that started on the phone may do. Default-deny; see
 * `classifyAction`. Input-dependent limits narrow an allowed action further:
 * a started session or a default mode above `auto` (full-access), a
 * send to a session above that mode, soul and habit edits.
 */
export async function phoneVerdict(
  source: Session,
  action: string,
  input: Record<string, unknown>,
  host: AgentAppHost,
): Promise<PhoneVerdict> {
  const cls = classifyAction(action);
  if (cls === "desktop")
    return desktopOnly(
      hardLimitAction(action)
        ? `${action}: deleting, pushing, opening a PR or syncing cannot be done from the phone. Decide it on the desktop.`
        : `${action} changes things that last or run on their own. Only the desktop can allow it.`,
    );
  if (action === "sessions.start") {
    // Only a harness whose permission contract is verified takes phone-origin work (G0).
    const harness = input.harness ?? source.harness;
    if (!phoneSafeHarness(harness))
      return desktopOnly(`Start a session on ${String(harness)}. Only the desktop can use that agent.`);
    // A worktree is created on disk: the desktop's alone, as worktrees.create is.
    if (input.workspaceMode === "worktree")
      return desktopOnly("Start a session in a new worktree. Only the desktop can allow it.");
    // A phone-origin start inherits the phone cap for its project, not the chief's own mode.
    const mode = input.runtimeMode === undefined ? phoneStartMode(source, input, host) : input.runtimeMode;
    if (!knownMode(mode) || !phoneMode(mode))
      return desktopOnly(
        `Start a session in ${String(mode)} mode. Only the desktop can allow full access.`,
      );
    // Above supervised only inside a project from the workspace list (real paths, never
    // home, `/` or an ancestor of home): the folder a phone turn may work in.
    if (mode !== "supervised") {
      await host.primePaths?.([startProject(source, input)]);
      if (!cwdInsideProject(startProject(source, input), phoneContext(source, host, false)))
        return desktopOnly(
          "Start a session that edits without asking outside a project in your list. Only the desktop can allow it.",
        );
    }
  }
  if (action === "sessions.send") {
    if (typeof input.sessionId !== "string")
      return { ...desktopOnly("sessions.send needs a sessionId."), refuse: true };
    const target = await host.session(input.sessionId).catch(() => null);
    if (!target)
      return { ...desktopOnly(`sessions.send: no session ${input.sessionId.slice(0, 80)} in this project.`), refuse: true };
    if (!phoneSafeHarness(target.harness))
      return desktopOnly(`Send a prompt to a ${target.harness} session. Only the desktop can use that agent.`);
    if (!phoneMode(target.runtimeMode))
      return desktopOnly(
        `Send a prompt to a session running in ${target.runtimeMode} mode. Only the desktop can allow it.`,
      );
    if (!input.sessionId.startsWith(`app-${source.id}-`))
      return askPhone(
        `Send a prompt to the session “${redactSecrets(target.title || input.sessionId).slice(0, 80)}”, which the chief did not start.`,
      );
  }
  if (action === "antes.create" || action === "antes.update") {
    const mode = (input.providerDefaults as { runtimeMode?: unknown } | undefined)?.runtimeMode;
    if (mode !== undefined && (!knownMode(mode) || !phoneMode(mode)))
      return desktopOnly(
        `Set an Ante's default permission mode to ${String(mode)}. Only the desktop can allow it.`,
      );
  }
  // Souls and habits are standing instructions: the desktop decides them.
  if (action === "antes.update" && (input.soul !== undefined || input.habit !== undefined))
    return desktopOnly("Change an Ante's soul or habits. Only the desktop can allow it.");
  if (cls === "approve")
    return askPhone(`${action} was asked for from the phone and waits for your approval.`);
  return { allow: true };
}

// ---------------------------------------------------------------------------
// Approval content: what the owner is shown before deciding

const ROW_MAX = 1_200;
const CONTENT_MAX_ROWS = 8;
/** The longest one row may be (`CONTENT_TEXT_MAX` in operator.rs). */
const DIFF_REVIEW_MAX = 2_400;
/** An input name that can stand as a row's label; any other is shown inside a row's text. */
const PLAIN_LABEL = /^[A-Za-z_][\w.-]{0,23}$/;

/** What `agentApp` resolves for a call, passed in so the owner is shown what will really be used. */
export type ApprovalDeps = {
  soulChangeDetail(current: string, next: string): string;
  startLaunch(source: Session, input: Record<string, unknown>, host: AgentAppHost): QuickLaunch;
  requireProject(source: Session, input: Record<string, unknown>, host: AgentAppHost): string;
};

/** One thing the owner is shown: its whole text, and how much of it the Approvals list has room for. */
type ShownItem = {
  label: string;
  text: string;
  max: number;
  tooLong?: string;
  /** The label is an input name nobody chose for a row, so it may not pose as one. */
  raw?: boolean;
};

const asText = (value: unknown) =>
  // A blank string would look like a missing one, and "false" like false, so those are quoted.
  typeof value === "string" && value.trim() && !readsAsJson(value) ? value : (JSON.stringify(value) ?? "undefined");
const setIn = (text: string) => text.replace(/\n/g, "\n  ");

const habitNow = (habit: Habit) =>
  `now ${habit.enabled ? "on" : "paused"}, ${habitScheduleLabel(habit.schedule)}`;

/**
 * Everything a call would act on, whole. An input field leaves `left` only when
 * its value is put in an item, and whatever is still there at the end is shown
 * under its own name: a field nobody thought of is never dropped. `incomplete`:
 * something the owner needs (which habit, which project) could not be read.
 */
async function describeCall(
  source: Session,
  action: string,
  input: Record<string, unknown>,
  host: AgentAppHost,
  deps: ApprovalDeps,
): Promise<{ items: ShownItem[]; incomplete: boolean }> {
  const items: ShownItem[] = [];
  let incomplete = false;
  const show = (label: string, value: unknown, max = ROW_MAX, tooLong?: string) => {
    if (value !== undefined) items.push({ label, text: asText(value), max, ...(tooLong ? { tooLong } : {}) });
  };
  const reader = (from: Record<string, unknown>) => {
    const left = new Set(Object.keys(from).filter((key) => from[key] !== undefined));
    return {
      field(key: string, label: string, max = ROW_MAX) {
        if (left.delete(key)) show(label, from[key], max);
      },
      /** An id, with what it names now. Without that the owner cannot tell what would change. */
      async target(key: string, label: string, find: (id: string) => unknown) {
        const id = from[key];
        const found = typeof id === "string" ? await (async () => find(id))().catch(() => undefined) : undefined;
        left.delete(key);
        if (typeof found === "string") return show(label, `${found || "No name"} (id ${String(id)})`);
        incomplete = true;
        show(label, id === undefined ? "Not given" : `Could not be found (id ${asText(id)})`);
      },
      /** A SOUL.md, as the lines that change. */
      async soul(key: string, anteId: unknown) {
        if (typeof from[key] !== "string") return;
        left.delete(key);
        const next = from[key] as string;
        const current =
          typeof anteId === "string" ? await host.agentFiles(anteId).catch(() => undefined) : undefined;
        if (!current) incomplete = true;
        show(
          current ? "Soul (changed lines)" : "Soul (current one not readable)",
          current ? deps.soulChangeDetail(current.soul, next) : next,
          DIFF_REVIEW_MAX,
          "Review on desktop (the change is too large to show here)",
        );
      },
      /** Its value is already on show, item by item. */
      shown(key: string) {
        left.delete(key);
      },
      rest(prefix = "") {
        for (const key of left)
          items.push({ label: `${prefix}${key}`, text: asText(from[key]), max: ROW_MAX, raw: true });
        left.clear();
      },
    };
  };
  const call = reader(input);
  const session = async (id: string) => (await host.session(id))?.title;
  const note = async (id: string) => (await host.note(id))?.title;
  /** The project a call works in: the one it will use, which an omitted or short name does not say. */
  const project = () => {
    try {
      const path = deps.requireProject(source, input, host);
      show("Project", path);
      if (input.project === path) call.shown("project");
      return path;
    } catch {
      incomplete = true;
      show("Project", typeof input.project === "string" && input.project ? input.project : source.cwd);
      return undefined;
    }
  };
  /** The habit a change is for, as it is now, then each new value. */
  const habitChange = async (from: ReturnType<typeof reader>, change: Record<string, unknown>, anteId: unknown) => {
    let current: Habit | undefined;
    await from.target("id", "Habit", async (id) => {
      current = (await host.habits?.load(String(anteId)))?.find((habit) => habit.id === id);
      return current && `“${current.name}”, ${habitNow(current)}`;
    });
    from.field("name", "New name");
    newSchedule(from, change);
    from.field("enabled", "Enabled");
    from.field("instructions", "Instructions", DIFF_REVIEW_MAX);
    // What it already says goes on running, or is what is replaced.
    show(change.instructions === undefined ? "Instructions now" : "Instructions until now", current?.instructions, DIFF_REVIEW_MAX);
  };
  const newSchedule = (from: ReturnType<typeof reader>, change: Record<string, unknown>) => {
    try {
      if (change.schedule !== undefined) show("New schedule", habitScheduleLabel(habitSchedule(change.schedule)));
    } catch {
      // Not a schedule: the call will refuse it, and the value is shown as given.
    }
    from.field("schedule", "Schedule as given");
  };
  switch (action) {
    case "sessions.start": {
      call.field("prompt", "Prompt");
      let launch: QuickLaunch | undefined;
      try {
        launch = deps.startLaunch(source, input, host);
      } catch {
        incomplete = true;
      }
      project();
      // The mode it will run in, from the launch itself.
      if (launch) {
        show("Mode", launch.runtimeMode);
        if (input.runtimeMode === launch.runtimeMode) call.shown("runtimeMode");
      } else if (input.runtimeMode === undefined)
        show("Mode", host.phoneCall || host.turnOrigin(source.id) === "phone" ? phoneStartMode(source, input, host) : source.runtimeMode);
      call.field("runtimeMode", "Mode");
      if (launch) {
        show(
          "Working copy",
          launch.workspaceMode === "worktree"
            ? `A new worktree from ${launch.worktreeBase ?? "HEAD"}`
            : (launch.worktreeCwd ?? "The project folder itself"),
        );
        show("Provider", `${launch.harness} ${launch.model || "(its default model)"}`);
        if (Object.keys(launch.modelSettings ?? {}).length) show("Model settings", launch.modelSettings);
        // Given and used as given: the rows above already say these.
        for (const key of ["worktreeBase", "worktreeCwd", "harness", "model"] as const)
          if (input[key] === launch[key]) call.shown(key);
      } else show("Working copy", "Could not be worked out");
      break;
    }
    case "sessions.send": {
      const target =
        typeof input.sessionId === "string" ? await host.session(input.sessionId).catch(() => null) : null;
      await call.target("sessionId", "Session", session);
      if (target) {
        show("Project", target.cwd);
        show("Working copy", target.worktreeCwd);
        // The mode the turn will run in, which for the phone's is not always the session's.
        if (host.phoneCall) await host.primePaths?.([target.worktreeCwd ?? target.cwd]);
        show("Mode", host.phoneCall ? phoneTurnMode(target, phoneContext(source, host, host.isAnte(target.id) || isAnteCopy(target.id))) : target.runtimeMode);
        show("Provider", `${target.harness} ${target.model}`);
      }
      call.field("prompt", "Prompt");
      break;
    }
    case "sessions.draft":
    case "sessions.stop":
    case "sessions.archive":
    case "sessions.delete":
      await call.target("sessionId", "Session", session);
      call.field("prompt", "Draft");
      break;
    case "folders.move": {
      const cwd = project();
      await call.target("sessionId", "Session", session);
      if (input.folderId !== undefined)
        await call.target("folderId", "Folder", (id) =>
          cwd ? loadSessionFolders(cwd).find((folder) => folder.id === id)?.name : undefined,
        );
      call.field("newFolderName", "New folder");
      break;
    }
    case "worktrees.create":
      call.field("branch", "Branch");
      project();
      if (input.base === undefined && input.existing !== true) show("Base", "HEAD");
      break;
    case "items.move":
    case "items.delete":
      await call.target("id", "Item", note);
      if (action === "items.delete" && typeof input.id === "string")
        show("Text now", (await host.note(input.id).catch(() => null))?.body || undefined, DIFF_REVIEW_MAX);
      break;
    case "itemFolders.rename":
      await call.target("id", "Folder", async (id) =>
        (await host.itemTools?.folders())?.find((folder) => folder.id === id)?.name,
      );
      call.field("name", "New name");
      break;
    case "artifacts.write":
      if (input.id !== undefined)
        await call.target("id", "Artifact", async (id) => (await host.artifact?.(id))?.title);
      break;
    case "automations.run":
    case "automations.setEnabled": {
      let found: Automation | undefined;
      await call.target("id", "Automation", async (id) => {
        found = (await listAutomations()).find((automation) => automation.id === id);
        return found && `“${found.name}”, now ${found.enabled ? "on" : "paused"}, ${automationScheduleLabel(found)}`;
      });
      call.field("enabled", "Enabled");
      // Running it, or turning it on, runs what it already says.
      if (found && input.enabled !== false) {
        show("Project", found.cwd);
        show("Working copy", found.workspaceMode === "worktree" ? "A new worktree" : found.worktreeCwd);
        show("Mode", found.runtimeMode);
        show("Provider", `${found.harness} ${found.model}`);
        show("Model settings", found.modelSettings);
        show("Prompt now", found.prompt, DIFF_REVIEW_MAX);
      }
      break;
    }
    case "antes.create":
      call.field("name", "Name");
      call.field("soul", "Soul", DIFF_REVIEW_MAX);
      call.field("identity", "Identity");
      call.field("providerDefaults", "Defaults");
      break;
    case "antes.archive":
    case "antes.update": {
      await call.target("id", "Ante", (id) => host.antes?.list().find((entry) => entry.id === id)?.name);
      call.field("name", "New name");
      call.field("identity", "Identity");
      call.field("providerDefaults", "Defaults");
      await call.soul("soul", input.id);
      const habit = input.habit;
      if (action === "antes.update" && habit && typeof habit === "object" && !Array.isArray(habit)) {
        const change = habit as Record<string, unknown>;
        const nested = reader(change);
        nested.field("op", "Habit change");
        if (change.op === "add") {
          nested.field("name", "Habit");
          newSchedule(nested, change);
          nested.field("instructions", "Instructions", DIFF_REVIEW_MAX);
        } else await habitChange(nested, change, input.id);
        nested.rest("habit.");
        call.shown("habit");
      }
      break;
    }
    case "soul.update":
      await call.soul("text", host.anteOf?.(source.id)?.id);
      break;
    case "habits.add":
      call.field("name", "Habit");
      newSchedule(call, input);
      call.field("instructions", "Instructions", DIFF_REVIEW_MAX);
      break;
    case "habits.update":
      await habitChange(call, input, host.anteOf?.(source.id)?.id);
      break;
    case "habits.run":
    case "habits.remove": {
      let current: Habit | undefined;
      await call.target("id", "Habit", async (id) => {
        current = (await host.habits?.load(String(host.anteOf?.(source.id)?.id)))?.find((habit) => habit.id === id);
        return current && `“${current.name}”, ${habitNow(current)}`;
      });
      show("Instructions now", current?.instructions, DIFF_REVIEW_MAX);
      break;
    }
    case "memory.add":
    case "chief.memory.add":
      // Memory is injected into later runs, full-access habit runs included:
      // the owner decides on the exact text.
      call.field("fact", "Memory text", DIFF_REVIEW_MAX);
      call.field("topic", "Topic");
      call.field("until", "Expires");
      break;
    case "memory.replace":
    case "memory.remove":
    case "chief.memory.replace":
    case "chief.memory.remove": {
      const own = host.anteOf?.(source.id)?.id ?? "";
      const topic = input.topic === undefined ? "" : String(input.topic);
      let entry: string | undefined;
      try {
        const file = await host.readAgentFile(
          action.startsWith("chief.") ? chiefMemoryNamespace(own) : own,
          topic ? `memory/${topicName(topic)}.md` : "MEMORY.md",
        );
        entry = removeMemoryEntry(file.text ?? "", String(input.find).trim()).removed;
      } catch {
        incomplete = true;
      }
      // "find" is only a part of it: the whole entry is what goes.
      show("Entry now", entry ?? "Could not be found");
      call.field("find", "Found by");
      call.field("fact", "New text", DIFF_REVIEW_MAX);
      break;
    }
  }
  call.rest();
  return { items, incomplete };
}

/** At most the 500 characters that Rust takes: written out, a hidden character is up to nine. */
function shownSummary(text: string): string {
  const whole = visible(redactSecrets(text));
  return whole.length > 500 ? `${whole.slice(0, 499).replace(/[\uD800-\uDBFF]$/, "")}…` : whole;
}

/**
 * What the owner sees on the Approvals list (desktop and phone), built from
 * the call's structured input and never from model-written prose. Anything cut
 * short, hidden as a secret or not found sets `reviewOnDesktop`: the phone
 * cannot approve it, and the desktop asks again with the whole call.
 */
export async function approvalContent(
  source: Session,
  action: string,
  input: Record<string, unknown>,
  host: AgentAppHost,
  deps: ApprovalDeps,
): Promise<ApprovalContent> {
  const { items, incomplete } = await describeCall(source, action, input, host, deps);
  let review = incomplete;
  const readable = (text: string) => {
    const redacted = redactSecrets(text);
    // The «redacted» mark stands where the value was: the owner has not seen all of it.
    if (redacted !== text) review = true;
    return visible(redacted);
  };
  const row = ({ label, text, max, tooLong }: ShownItem) => {
    const whole = readable(text);
    if (whole.length <= max) return { label, text: whole };
    review = true;
    // Never half of a surrogate pair: Rust refuses such text.
    return { label, text: tooLong ?? `${whole.slice(0, max).replace(/[\uD800-\uDBFF]$/, "")}…` };
  };
  const named = items.filter((item) => !item.raw || PLAIN_LABEL.test(item.label));
  if (items.length > CONTENT_MAX_ROWS) named.splice(CONTENT_MAX_ROWS - 1);
  const together = items.filter((item) => !named.includes(item));
  const rows = named.map(row);
  // More than the list has rows for: the rest share one, each on a line of its own.
  if (together.length)
    rows.push(row({ label: "Also", text: itemLines(together), max: DIFF_REVIEW_MAX }));
  if (!rows.length) {
    rows.push({ label: "Details", text: "Review on desktop" });
    review = true;
  }
  return { rows, ...(review ? { reviewOnDesktop: true } : {}) };
}

/** Later lines of a value are set in, so none of them reads as an item of its own. */
const itemLines = (items: readonly ShownItem[]) =>
  items.map(({ label, text }) => `${setIn(label)}: ${setIn(text)}`).join("\n");

/** The whole call for the desktop's own dialog: nothing cut, nothing hidden. The dialog escapes it. */
export async function approvalDetail(
  source: Session,
  action: string,
  input: Record<string, unknown>,
  host: AgentAppHost,
  deps: ApprovalDeps,
): Promise<string> {
  const { items } = await describeCall(source, action, input, host, deps);
  return itemLines(items) || "It was given no input.";
}

/** Whether what the owner was shown is still what the call would act on. */
export function sameContent(a: ApprovalContent | undefined, b: ApprovalContent): boolean {
  const text = (content: ApprovalContent) =>
    JSON.stringify([content.rows.map((row) => [row.label, row.text]), !!content.reviewOnDesktop]);
  return !!a && text(a) === text(b);
}

// ---------------------------------------------------------------------------
// Queued calls: persisted with the approval, re-read before they run

/** What a re-run of an approved call needs to trust: the decision as Rust now holds it. */
export type ApprovedRun = {
  approvalId: string;
  decidedBy: "phone" | "desktop";
  /** What the owner was shown; the run is refused when the call would act on something else now. */
  content?: ApprovalContent;
  /** The dialog's content was shown on the Approvals list, so the click is the confirm. */
  contentShown: boolean;
  /** The approval was desktop-only: only a desktop decision lets a hard limit pass. */
  desktopOnly: boolean;
  /** The origin stored with the approval: the call replays with it, whoever decided (G3). */
  origin: OperatorOrigin;
  /** The mode the phone showed for the turn that asked, stored with the call. The chat may have gone on since. */
  shownMode?: RuntimeMode;
};

/**
 * Queues a phone-origin call as an approval with its content and the call
 * itself, persisted in Rust, so it survives a restart. Nothing runs until a
 * decision; `armApprovalReplay` carries it out.
 */
export async function queuePhoneApproval(
  source: Session,
  requestId: string,
  action: string,
  input: Record<string, unknown>,
  verdict: Extract<PhoneVerdict, { allow: false }>,
  host: AgentAppHost,
  deps: ApprovalDeps,
): Promise<unknown> {
  const anteId = anteIdOf(source, host);
  const content = await approvalContent(source, action, input, host, deps);
  // The phone whose turn this is: only it may decide the approval from a phone. When no phone
  // started the turn (one joined a desktop turn), it is no phone's to decide.
  const originDevice = deviceOfTurn(source);
  const shownMode = phoneContext(source, host).shownMode;
  const phoneMayDecide = verdict.phoneMayDecide && !content.reviewOnDesktop && !!originDevice;
  const approval = await requestApproval({
    action,
    // Every phone shows the summary, also in its Face ID prompt, and it can quote what the agent or a title says.
    summary: shownSummary(verdict.summary),
    anteId,
    origin: "phone",
    ...(originDevice ? { originDeviceId: originDevice } : {}),
    phoneMayDecide,
    content,
    call: { action, input, sourceSessionId: source.id, requestId, ...(shownMode ? { shownMode } : {}) },
  });
  // requestApproval raises the `approval` attention item itself (the Rust store does).
  auditAction(source, host, action, "queued");
  return {
    pending: true,
    approvalId: approval.id,
    phoneMayDecide,
    note: phoneMayDecide
      ? "Queued. The owner can approve it from the phone or the desktop; it runs once approved."
      : "Queued. This can only be approved on the desktop; it runs once approved. Do not retry.",
  };
}

/**
 * Carries out approved calls. Listens for decisions, but trusts only what it
 * re-reads from Rust: the approval's status and its stored call, claimed once
 * so a repeated event cannot run it twice. Calls approved while the app was
 * closed are not re-armed at launch: they wait for "Run now". `run` re-checks the hard limits
 * against the state as it is now; this only decides whether to call it.
 */
/** What an app-action approval came to, for the conversation that asked (a visible block). */
export type ApprovalReport = { sessionId: string; text: string };

/** One part of an approved call is done and stays, and a later one failed. The message says which. */
export class PartlyDoneError extends Error {}

export function armApprovalReplay(
  run: (call: ApprovalCall, approved: ApprovedRun) => Promise<unknown>,
  /** Posts the outcome into the conversation that asked, so the parent conversation shows it. */
  report: (report: ApprovalReport) => void = () => {},
  /**
   * Whether this window has the conversation that asked, opened if need be. Every window hears of a decision, and the
   * one that claims it has to run it: a window without the conversation leaves it to the one that has it.
   */
  ready: (sessionId: string) => Promise<boolean> = async () => true,
  leaveFor = 5_000,
): () => void {
  const handle = async (id: string) => {
    const read = await getApproval(id).catch(() => undefined);
    // A tool approval answers a live harness request: phoneToolApprovals.ts carries it out.
    if (!read || read.workflow === "tool") return;
    const base = { origin: read.origin, anteId: read.anteId, action: read.action };
    const asked = read.call?.sourceSessionId;
    const say = (text: string) => asked && report({ sessionId: asked, text: `${text}: ${read.summary}` });
    if (read.status !== "approved") {
      if (read.status === "denied" || read.status === "expired") {
        appendAudit({ ...base, outcome: "refused", note: read.status });
        say(
          read.status === "denied"
            ? `Denied${read.decidedBy ? ` on the ${read.decidedBy}` : ""}`
            : "The approval expired; it did not run",
        );
      }
      return;
    }
    const has = () => (asked ? ready(asked).catch(() => false) : Promise.resolve(true));
    if (!(await has())) {
      await new Promise((resolve) => setTimeout(resolve, leaveFor));
      // Still not claimed: no window has it. Then this one says so.
      await has();
    }
    const claimed = await claimApproval(id).catch(() => undefined);
    if (!claimed?.call || claimed.decidedBy === undefined) return;
    const approved: ApprovedRun = {
      approvalId: claimed.id,
      decidedBy: claimed.decidedBy,
      ...(claimed.content ? { content: claimed.content } : {}),
      contentShown: !!claimed.content && !claimed.content.reviewOnDesktop,
      desktopOnly: !claimed.phoneMayDecide,
      origin: claimed.origin,
      ...(claimed.call.shownMode !== undefined ? { shownMode: asShownMode(claimed.call.shownMode) } : {}),
    };
    try {
      await run(claimed.call, approved);
    } catch (error) {
      const message = redactSecrets(String((error as Error)?.message ?? error)).slice(0, 300);
      await finishApproval(id, "failed", message).catch(() => undefined);
      say(`Approved on the ${claimed.decidedBy} but ${error instanceof PartlyDoneError ? "only part of it was done" : "it did not run"} (${message})`);
      raiseAttention({
        kind: "error",
        title: `${read.action} was approved but ${error instanceof PartlyDoneError ? "only part of it was done" : "did not run"}`,
        detail: message,
        anteId: read.anteId,
        approvalId: read.id,
      }).catch(() => undefined);
      return;
    }
    // Done, whether or not that can be written down.
    const unrecorded = await finishApproval(id, "ok", "approved").then(() => null, (error: unknown) => redactSecrets(String((error as Error)?.message ?? error)).slice(0, 300));
    say(`Approved on the ${claimed.decidedBy} and done${unrecorded === null ? "" : `, but its result could not be recorded (${unrecorded}). Do not run it again`}`);
    if (unrecorded !== null)
      raiseAttention({
        kind: "error",
        title: `${read.action} was approved and done, but its result could not be recorded`,
        detail: unrecorded,
        anteId: read.anteId,
        approvalId: read.id,
      }).catch(() => undefined);
  };
  const stop = onApprovalDecided((event) => void handle(event.id));
  // Approved while the app was closed: never replayed from the file. Rust marks
  // them needs-desktop-confirm; the desktop's "Run now" announces them like a
  // fresh decision, and `handle` runs them then.
  void recoverApprovals().catch(() => undefined);
  return stop;
}

// ---------------------------------------------------------------------------
// antes.* and attention.raise

function text(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new Error(`${name} must be a non-empty string under ${max} characters`);
  return value.trim();
}

/** Opaque JSON, kept small. */
function opaque(value: unknown, name: string): unknown {
  if (value === undefined) return undefined;
  let size: number;
  try {
    size = JSON.stringify(value)?.length ?? 0;
  } catch {
    throw new Error(`${name} must be JSON`);
  }
  if (size > 20_000) throw new Error(`${name} must be under 20000 characters of JSON`);
  return value;
}

export const CHIEF_FIELDS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["antes.list", []],
  ["antes.read", ["id"]],
  ["antes.create", ["name", "soul", "identity", "providerDefaults"]],
  ["antes.update", ["id", "name", "identity", "providerDefaults", "soul", "soulHash", "habit"]],
  ["antes.archive", ["id"]],
  ["antes.triage", ["id"]],
  ["attention.raise", ["kind", "title", "detail", "anteId", "sessionId", "projectId"]],
];

type Deps = {
  /** Shows the whole call under `summary`, and throws unless it is allowed and still the same afterwards. */
  confirm(summary: string): Promise<void>;
};

/** What was shown is what is changed or run: not a habit edited in the moment after the question. */
export function requireSameHabit(shown: Habit, current: Habit): void {
  const text = (habit: Habit) =>
    JSON.stringify([habit.name, habit.instructions, habitScheduleLabel(habit.schedule), habit.schedule, habit.enabled]);
  if (text(shown) !== text(current))
    throw new Error("The habit changed while the user was being asked. Look at it again and retry.");
}

type HabitInput = { op?: unknown; id?: unknown; name?: unknown; instructions?: unknown; schedule?: unknown; enabled?: unknown };

/** The habit change of antes.update, checked but not made: what it does, in words, and doing it. */
async function habitChange(
  host: AgentAppHost,
  anteId: string,
  habit: HabitInput,
  now: number,
): Promise<{ what(ante: string): string; apply(): Promise<void> }> {
  const habits = host.habits;
  if (!habits) throw new Error("Habits are not available");
  if (habit.op === "add") {
    const name = text(habit.name, "habit.name", 80);
    const instructions = text(habit.instructions, "habit.instructions", 4_000);
    const schedule = habitSchedule(habit.schedule);
    return {
      what: (ante) => `adding the habit “${name}” (${habitScheduleLabel(schedule)}) to ${ante}, which runs on its own`,
      apply: () =>
        habits.update(anteId, (list) => {
          if (list.length >= HABITS_MAX) throw new Error(`An Ante can have at most ${HABITS_MAX} habits`);
          return { habits: [...list, newHabit({ name, instructions, schedule }, now)], result: undefined };
        }),
    };
  }
  if (habit.op !== "update")
    throw new Error("habit.op must be add or update (archive an Ante instead of deleting habits)");
  const id = text(habit.id, "habit.id", 128);
  const shown = (await habits.load(anteId)).find((entry) => entry.id === id);
  if (!shown) throw new Error("No habit with that id; run antes.read");
  if (habit.enabled !== undefined && typeof habit.enabled !== "boolean")
    throw new Error("habit.enabled must be true or false");
  const next: Partial<Habit> = {
    ...(habit.name === undefined ? {} : { name: text(habit.name, "habit.name", 80) }),
    ...(habit.instructions === undefined ? {} : { instructions: text(habit.instructions, "habit.instructions", 4_000) }),
    ...(habit.schedule === undefined ? {} : { schedule: habitSchedule(habit.schedule) }),
    ...(habit.enabled === undefined ? {} : { enabled: habit.enabled }),
  };
  return {
    what: (ante) => `changing the habit “${shown.name}” of ${ante}, which runs on its own`,
    apply: () =>
      habits.update(anteId, (all) => {
        const base = all.find((entry) => entry.id === id);
        if (!base) throw new Error("No habit with that id; run antes.read");
        requireSameHabit(shown, base);
        const merged: Habit = { ...base, ...next };
        if (next.schedule || (merged.enabled && !base.enabled)) merged.nextRunAt = nextHabitRunAt(merged.schedule, now);
        return { habits: all.map((entry) => (entry.id === id ? merged : entry)), result: undefined };
      }),
  };
}

export async function handleChiefAction(
  source: Session,
  action: string,
  input: Record<string, unknown>,
  host: AgentAppHost,
  deps: Deps,
): Promise<unknown> {
  if (action === "attention.raise") {
    const kind = input.kind as AttentionKind;
    if (!ATTENTION_KINDS.includes(kind))
      throw new Error(`kind must be one of: ${ATTENTION_KINDS.join(", ")}`);
    const id = await raiseAttention({
      kind,
      title: redactSecrets(text(input.title, "title", 120)),
      ...(input.detail === undefined
        ? {}
        : { detail: redactSecrets(text(input.detail, "detail", 1000)) }),
      anteId: input.anteId === undefined ? anteIdOf(source, host) : text(input.anteId, "anteId", 128),
      ...(input.sessionId === undefined ? {} : { sessionId: text(input.sessionId, "sessionId", 256) }),
      ...(input.projectId === undefined ? {} : { projectId: text(input.projectId, "projectId", 512) }),
    });
    return { raised: true, id };
  }
  const antes = host.antes;
  if (!antes) throw new Error("Ante management is not available");
  const known = (id: unknown) => {
    const found = antes.list().find((entry) => entry.id === text(id, "id", 128));
    if (!found) throw new Error("No Ante with that id; run antes.list");
    return found;
  };
  switch (action) {
    case "antes.list":
      return { antes: antes.list(), chief: host.chiefAnteId?.() };
    case "antes.read": {
      const found = known(input.id);
      const read = await antes.read(found.id);
      if (!read) throw new Error("No Ante with that id; run antes.list");
      const habits = (await host.habits?.load(found.id)) ?? [];
      return {
        ...read,
        habits: habits.map((habit) => ({
          id: habit.id,
          name: habit.name,
          schedule: habitScheduleLabel(habit.schedule),
          enabled: habit.enabled,
        })),
      };
    }
    case "antes.create": {
      const created = await antes.create({
        name: text(input.name, "name", 80),
        soul: text(input.soul, "soul", 240_000),
        identity: opaque(input.identity, "identity"),
        providerDefaults: opaque(input.providerDefaults, "providerDefaults"),
      });
      return { created };
    }
    case "antes.update": {
      const found = known(input.id);
      const patch = {
        ...(input.name === undefined ? {} : { name: text(input.name, "name", 80) }),
        identity: opaque(input.identity, "identity"),
        providerDefaults: opaque(input.providerDefaults, "providerDefaults"),
      };
      const soul =
        input.soul === undefined
          ? undefined
          : typeof input.soul === "string" && input.soul.length <= 240_000
            ? input.soul
            : (() => {
                throw new Error("soul must be a string under 240000 characters");
              })();
      const soulHash = soul === undefined ? "" : text(input.soulHash, "soulHash", 128);
      const habit = input.habit as
        | { op?: unknown; id?: unknown; name?: unknown; instructions?: unknown; schedule?: unknown; enabled?: unknown }
        | undefined;
      if (habit !== undefined && (typeof habit !== "object" || habit === null))
        throw new Error("habit must be an object with op add or update");
      const now = (host.now?.() ?? new Date()).getTime();
      const change = habit === undefined ? undefined : await habitChange(host, found.id, habit, now);
      if (patch.name === undefined && patch.identity === undefined && patch.providerDefaults === undefined && soul === undefined && !change)
        throw new Error("Supply name, identity, providerDefaults, soul (with soulHash) or habit");
      // Soul and habits are proposals: the owner confirms the whole call, before any of it is applied.
      if (soul !== undefined || change)
        await deps.confirm(
          `The chief proposes ${[
            soul === undefined ? "" : `replacing ${found.name}'s SOUL.md (its standing instructions) with ${soul.length} characters of new text`,
            change ? change.what(found.name) : "",
          ].filter(Boolean).join(", and ")}.`,
        );
      if (soul !== undefined) {
        try {
          await host.writeAgentFile(found.id, "SOUL.md", soul, soulHash);
        } catch (error) {
          if (error instanceof AnteFileConflict)
            throw new Error(
              "SOUL.md changed since you read it. Run antes.read and reapply the change to the current text.",
            );
          throw error;
        }
      }
      const done = soul === undefined ? [] : ["SOUL.md was replaced"];
      const step = async (what: string, act: () => unknown) => {
        try {
          await act();
        } catch (error) {
          if (done.length === 0) throw error;
          throw new PartlyDoneError(`${done.join(" and ")}, but ${what}: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      if (change) {
        await step("the habit was not changed", change.apply);
        done.push(habit!.op === "add" ? "the habit was added" : "the habit was changed");
      }
      if (patch.name !== undefined || patch.identity !== undefined || patch.providerDefaults !== undefined)
        await step("the name, identity or defaults were not changed", () => antes.update(found.id, patch));
      const applied = [
        patch.name !== undefined && "name",
        patch.identity !== undefined && "identity",
        patch.providerDefaults !== undefined && "providerDefaults",
        soul !== undefined && "soul",
        !!change && "habit",
      ].filter((entry): entry is string => !!entry);
      return { id: found.id, applied };
    }
    case "antes.archive": {
      const found = known(input.id);
      if (found.id === host.chiefAnteId?.())
        throw new Error("The chief cannot archive itself; choose another chief in Settings first");
      const archived = antes.archive(found.id);
      if (!archived) throw new Error("That Ante cannot be archived");
      return { archived: true, id: found.id, note: "Nothing was deleted; its files, memory and sessions remain." };
    }
    case "antes.triage": {
      const found = known(input.id);
      const triage = await antes.triage(found.id);
      if (!triage) throw new Error("No Ante with that id; run antes.list");
      return triage;
    }
  }
  throw new Error(`Unknown app action: ${action}`);
}

export type { TurnOrigin };

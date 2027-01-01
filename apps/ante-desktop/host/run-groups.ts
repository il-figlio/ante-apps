// Persistent run groups (dev.antigma/v1). Lives beside the host store in the
// same SQLite database, so a group outlives the client that created it and
// a restarted runner can still report what happened.
//
// SCOPE (Milestone F-7): this is the HEADLESS HOST's run-group engine only. It
// is a persistence and reporting layer for groups created over the host's
// dev.antigma/v1 API; it does not start, watch or time out members. The
// desktop app's Parallel feature runs its own groups through the single
// interactive engine in `src/features/parallel` (state machine in
// `parallelGroup.ts`, orchestration, start timeout and idle watchdog in
// `parallelController.ts`). The two are deliberately not merged: the host has
// no renderer to observe sessions from, and its persisted record format is a
// wire contract. Behaviour that must hold for both (e.g. "no member hangs
// silently") belongs in the desktop controller; if the host ever launches
// members itself it must reuse that model rather than grow a third copy.
// `MemberState` here intentionally has no "silent": a host-side member is
// either running or terminal until a client reports otherwise.
import { safeExec } from "./safe-git";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const exec = safeExec;

export type MemberState =
  | "queued"
  | "starting"
  | "working"
  | "needs-you"
  | "done"
  | "failed"
  | "stopped";

export const ACTIVE_STATES: ReadonlySet<MemberState> = new Set([
  "queued",
  "starting",
  "working",
  "needs-you",
]);

export type RunGroupMember = {
  memberId: string;
  sessionId: string;
  harness: string;
  model: string;
  worktree: string;
  branch: string;
  state: MemberState;
  error?: string;
  /** Set once archive removed this member's worktree. */
  removed?: boolean;
};

export type RunGroup = {
  groupId: string;
  cwd: string;
  prompt: string;
  mode: "parallel";
  concurrency: number;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  members: RunGroupMember[];
};

export class RunGroupStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS run_groups (id TEXT PRIMARY KEY, cwd TEXT NOT NULL, created_at INTEGER NOT NULL, body TEXT NOT NULL)",
    );
  }

  put(group: RunGroup): RunGroup {
    const next = { ...group, updatedAt: Date.now() };
    this.db
      .prepare(
        "INSERT INTO run_groups VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
      )
      .run(next.groupId, next.cwd, next.createdAt, JSON.stringify(next));
    return next;
  }

  get(groupId: string): RunGroup | undefined {
    const row = this.db
      .prepare("SELECT body FROM run_groups WHERE id=?")
      .get(groupId) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as RunGroup) : undefined;
  }

  list(filter: { cwd?: string; includeArchived?: boolean } = {}): RunGroup[] {
    const rows = (
      filter.cwd
        ? this.db
            .prepare("SELECT body FROM run_groups WHERE cwd=? ORDER BY created_at DESC")
            .all(filter.cwd)
        : this.db.prepare("SELECT body FROM run_groups ORDER BY created_at DESC").all()
    ) as { body: string }[];
    return rows
      .map((row) => JSON.parse(row.body) as RunGroup)
      .filter((group) => filter.includeArchived || !group.archived);
  }

  /** A runner that starts finds no live members: settle what the last one left. */
  recover(): number {
    let changed = 0;
    for (const group of this.list({ includeArchived: true })) {
      if (!group.members.some((member) => ACTIVE_STATES.has(member.state))) continue;
      this.put({
        ...group,
        members: group.members.map((member) =>
          ACTIVE_STATES.has(member.state)
            ? {
                ...member,
                state: "stopped" as const,
                error:
                  member.state === "queued"
                    ? "Runner restarted before this member started"
                    : "Runner restarted during this member's turn",
              }
            : member,
        ),
      });
      changed += 1;
    }
    return changed;
  }
}

export type ArchiveOutcome = {
  memberId: string;
  worktree: string;
  outcome: "removed" | "kept" | "kept-dirty" | "already-removed" | "failed";
  error?: string;
};

/** Folders that only tools use. As `TOOLS_ONLY` in worktrees.rs: people keep things in `build`, `dist` and `target`. */
const TOOLS_ONLY = new Set(["node_modules", ".next", ".nuxt", ".turbo", "__pycache__", "DerivedData"]);

function rebuilt(worktree: string, line: string): boolean {
  const name = line.slice(3).replace(/^"|"$/g, "");
  const last = name.replace(/\/$/, "").split("/").pop()!;
  if (!name.endsWith("/")) return last === ".DS_Store";
  return TOOLS_ONLY.has(last) || (last === "target" && onlyCargo(join(worktree, name)));
}

const CARGO_FILES = new Set(["CACHEDIR.TAG", ".rustc_info.json", ".rustdoc_fingerprint.json", ".cargo-lock", ".future-incompat-report.json", ".DS_Store"]);
const CARGO_FOLDERS = new Set(["debug", "release", "doc", "package", "tmp", "cargo-timings"]);

/** Whether a `target` has nothing at its top but what Cargo puts there. As `only_cargo` in worktrees.rs. */
function onlyCargo(target: string): boolean {
  if (!existsSync(join(target, "CACHEDIR.TAG"))) return false;
  try {
    return readdirSync(target, { withFileTypes: true }).every((entry) =>
      entry.isDirectory()
        ? CARGO_FOLDERS.has(entry.name) || [".fingerprint", "debug", "release"].some((made) => existsSync(join(target, entry.name, made)))
        : entry.isFile() && CARGO_FILES.has(entry.name),
    );
  } catch {
    return false;
  }
}

/**
 * Remove member worktrees, never branches. A worktree with uncommitted work, or with ignored files such as `.env`,
 * is kept unless `discard` is set: archiving must not silently lose results.
 */
export async function removeMemberWorktrees(
  group: RunGroup,
  options: { keep?: string[]; discard?: boolean } = {},
): Promise<ArchiveOutcome[]> {
  const outcomes: ArchiveOutcome[] = [];
  for (const member of group.members) {
    const base = { memberId: member.memberId, worktree: member.worktree };
    if (member.removed) {
      outcomes.push({ ...base, outcome: "already-removed" });
      continue;
    }
    if (options.keep?.includes(member.memberId)) {
      outcomes.push({ ...base, outcome: "kept" });
      continue;
    }
    try {
      const { stdout } = await exec("git", ["-C", member.worktree, "status", "--porcelain", "--ignored"]);
      const lines = stdout.split("\n").filter(Boolean);
      const ignored = lines.filter((line) => line.startsWith("!! "));
      if (lines.length > ignored.length && !options.discard) {
        outcomes.push({ ...base, outcome: "kept-dirty" });
        continue;
      }
      const lost = ignored.filter((line) => !rebuilt(member.worktree, line)).map((line) => line.slice(3));
      if (lost.length && !options.discard) {
        outcomes.push({ ...base, outcome: "kept-dirty", error: `Git ignores these files, and they would be deleted: ${lost.slice(0, 5).join(", ")}` });
        continue;
      }
      await exec("git", [
        "-C",
        group.cwd,
        "worktree",
        "remove",
        ...(options.discard ? ["--force"] : []),
        member.worktree,
      ]);
      outcomes.push({ ...base, outcome: "removed" });
    } catch (error) {
      outcomes.push({
        ...base,
        outcome: "failed",
        error: error instanceof Error ? error.message.split("\n")[0] : String(error),
      });
    }
  }
  return outcomes;
}

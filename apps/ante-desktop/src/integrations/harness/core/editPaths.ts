import { pathsInside } from "../../../platform/tauri/fs";
import type { ApprovalDecision } from "./types";
import type { AcpToolInputs } from "./approvalRequest";
import { isPathName, plainName, REPLACED, soundsLikePath, WRITTEN } from "./pathNames";

type Rec = Record<string, unknown>;
const record = (value: unknown): Rec | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : undefined;

/** Arguments that name files inside a text, where they are not looked for. */
const PATCHES = new Set(["patch", "diff", "patchtext"]);
/** What an edit writes and replaces, which may look like anything. */
const TEXTS = new Set([...WRITTEN, ...REPLACED]);
const looksLikePath = (value: unknown): boolean =>
  Array.isArray(value) ? value.some(looksLikePath) : typeof value === "string" && /^\s*(~|\.{0,2}\/|file:)[^\n]*$/i.test(value);

/**
 * Every path the arguments of an edit state, at any depth. An empty text stands for one that cannot be read,
 * or an argument that may be a path under a name nobody knows. `stated` refuses it.
 */
export function argPaths(args: unknown): string[] {
  if (Array.isArray(args)) return args.flatMap(argPaths);
  return Object.entries(record(args) ?? {}).flatMap(([name, value]) => {
    const key = plainName(name);
    if (value == null) return [];
    if (PATCHES.has(key) && typeof value === "string") return value ? [""] : [];
    if (!isPathName(name)) {
      const texts = (Array.isArray(value) ? value : [value]).some((item) => typeof item === "string" && item !== "");
      if (typeof value === "string" && TEXTS.has(name)) return [];
      if (looksLikePath(value) || (texts && soundsLikePath(name))) return [""];
      return typeof value === "object" ? argPaths(value) : [];
    }
    return (Array.isArray(value) ? value : [value]).flatMap((item) =>
      typeof item === "string" ? [item] : record(item) ? argPaths(item) : [""],
    );
  });
}

/** The paths of an ACP message about a tool call: of its arguments, of its diffs and where it says it works. */
export function acpPaths(tool: Rec, args: unknown): string[] {
  const list = (value: unknown) => (Array.isArray(value) ? value : value == null ? [] : [value]);
  const of = (item: unknown) => {
    const path = record(item)?.path;
    return typeof path === "string" ? path : "";
  };
  return [
    ...argPaths(args),
    ...list(tool.locations).map(of),
    ...list(tool.content).filter((item) => record(item)?.type === "diff").map(of),
  ];
}

/**
 * The paths, when each is one a file is opened by. `~` and a URL are not: joined to a folder they seem inside it.
 * Neither is one with space around it or a control character, which the agent may take off.
 */
export function stated(paths: string[]): string[] | undefined {
  const all = [...new Set(paths)];
  return all.length > 0 && all.every((path) => path !== "" && path === path.trim() && !/[\0-\x1f\x7f]/.test(path) && !/^(~|[a-z][a-z0-9+.-]+:)/i.test(path)) ? all : undefined;
}

export const editsInside = (cwd: string, paths: string[]): Promise<boolean> => pathsInside(cwd, paths).catch(() => false);

/**
 * In Auto-accept edits, the answer to an ACP agent that asks about an edit: allowed when every path of it is stated
 * and in the project, and refused when the turn was stopped meanwhile. Null: ask.
 */
export async function acpEditDecision(
  live: { cwd: string; approvals: Map<number, (decision: ApprovalDecision) => void>; toolInputs: AcpToolInputs },
  id: number,
  params: unknown,
): Promise<ApprovalDecision | null> {
  const paths = live.toolInputs.editPaths(params);
  if (!paths) return null;
  // Whoever stops the turn empties the list.
  live.approvals.set(id, () => undefined);
  const inside = await editsInside(live.cwd, paths);
  if (!live.approvals.delete(id)) return "deny";
  // The agent may have named another file while these were looked at.
  const now = live.toolInputs.editPaths(params);
  return inside && now?.length === paths.length && now.every((path) => paths.includes(path)) ? "allow" : null;
}

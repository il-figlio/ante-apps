import type { RuntimeMode } from "../../../../features/sessions/model/session";

/**
 * The highest access each Grok session was opened with. Grok may keep Auto or always-approve in a session, and nothing
 * documented takes it back, so a session is only continued with at least that much. One that is not listed may have had
 * any: it is continued in Full access only.
 */
const KEY = "ante-desktop.grokSessionAccess";
const MOST = 1000;
/** Where there is no storage (the headless host), for as long as the process runs. */
let memory: string | null = null;

const step = (mode: RuntimeMode) => (mode === "full-access" ? 2 : mode === "auto" ? 1 : 0);
const stored = () => typeof localStorage !== "undefined";

function read(): Map<string, number> {
  try {
    const value: unknown = JSON.parse((stored() ? localStorage.getItem(KEY) : memory) ?? "[]");
    return new Map(Array.isArray(value) ? value.filter((entry) => typeof entry?.[0] === "string" && (entry[1] === 0 || entry[1] === 1)) : []);
  } catch {
    return new Map();
  }
}

export function mayContinueGrok(acpSessionId: string, mode: RuntimeMode): boolean {
  return step(mode) >= (read().get(acpSessionId) ?? 2);
}

/** Call before a session is continued, and as soon as a new one has its id. */
export function noteGrokAccess(acpSessionId: string, mode: RuntimeMode): void {
  const all = read();
  all.delete(acpSessionId);
  if (step(mode) < 2) all.set(acpSessionId, step(mode));
  const text = JSON.stringify([...all].slice(-MOST));
  if (!stored()) {
    memory = text;
    return;
  }
  try {
    localStorage.setItem(KEY, text);
  } catch {
    // Better none known than one listed with less than it had.
    localStorage.removeItem(KEY);
  }
}

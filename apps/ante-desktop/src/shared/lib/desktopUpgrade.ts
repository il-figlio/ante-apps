import previous from "./desktopCompatibility.json";
import { mergeRoster } from "./savedRoster";

/**
 * Older releases wrote these names into saved chats, browser profiles and
 * worktrees. Paired clients still use the phone keys. Keep the literal names
 * in the compatibility data file and use Ante names for all new local data.
 */
export const PHONE_ANTES = previous.phone.agents;
export const PHONE_ANTE_PREFIX = previous.phone.conversationPrefix;
export const LEGACY_OPERATOR_NAMES = previous.operatorAliases;
export const OLD_COMPLETION_PREFIX = previous.completionPrefix;
export const previousFields = previous.fields;
export const previousPreferences = previous.preferences;
const fieldAliases = Object.entries(previousFields);

// Old worker prompts retained a hidden assignment suffix in the saved user message.
export const previousAssignment = new RegExp(
  String.raw`(?:\r?\n[ \t]*)*<${previous.assignmentTag}\b[^>]*>[\s\S]*?</${previous.assignmentTag}>`,
  "gi",
);

export function previousOperator(text: string): RegExpMatchArray | null {
  const match = text.match(/^\s*\/([a-z]+)(?=\s|$)\s*/i);
  return match && LEGACY_OPERATOR_NAMES.includes(match[1].toLowerCase()) ? match : null;
}

/** For interpreting recorded shell commands only. Never launch a previous binary. */
export function previousDesktopExecutable(command: string): boolean {
  const name = command.split(/[/\\]/).pop()?.toLowerCase().replace(/\.exe$/, "");
  return !!name && previous.desktopExecutables.includes(name);
}

export function stripBranchPrefix(branch: string): string {
  const prefix = branch.split("/")[0];
  if (prefix !== "ante" && !previous.branchPrefixes.includes(prefix)) return branch;
  return branch.replace(/^[^/]+\/+/, "");
}

export function previousAgentBranch(branch: string): boolean {
  const prefix = previous.orchestrationPrefix;
  return branch.startsWith(prefix) && branch.length > prefix.length;
}

// Only translate the record itself. Never rewrite prompts, tool arguments, or nested user data.
export function upgradeStoredFields<T extends object>(record: T): T {
  let result: Record<string, unknown> | undefined;
  const data = record as Record<string, unknown>;
  for (const [current, old] of fieldAliases) {
    if (!Object.prototype.hasOwnProperty.call(data, old)) continue;
    result ??= { ...data };
    if (!Object.prototype.hasOwnProperty.call(data, current)) result[current] = data[old];
    delete result[old];
  }
  return result ? (result as T) : record;
}

const preferenceMarker = "ante-desktop.profileKeys.v1";
/** The last copy failed, and the app has run without the saved settings since. */
const failedMarker = "ante-desktop.profileKeys.failed";
const rosterKey = "ante-desktop:ante-roster";
// A list cleared *before* the failed copy is an existing choice. A list
// created on defaults *after* the failure still needs the legacy entries.
// Keep this the same size as "1" when storage is at its limit.
const alreadyEmpty = "E";
const oldPreferenceKeys = new Map([
  [previousPreferences.roster, "ante-desktop:ante-roster"],
  [previousPreferences.open, "ante-desktop:open-ante"],
  [previousPreferences.keybindings, "ante-desktop.keybindingOverrides"],
  [previousPreferences.backgrounds, "ante-desktop:project-chat-backgrounds"],
  [previousPreferences.enabled, "ante-desktop.antesEnabled"],
  [previousPreferences.railPinned, "ante-desktop.railAntesPinned"],
  [previousPreferences.menuBar, "ante-desktop.anteMenuBarIcon"],
  [previousPreferences.agents, "ante-desktop:antes"],
]);
const prefixes = Object.entries(previous.preferencePrefixes);

function currentPreferenceName(key: string) {
  const exact = oldPreferenceKeys.get(key);
  if (exact) return exact;
  for (const [source, target] of prefixes) {
    if (key.startsWith(source)) return target + key.slice(source.length);
  }
  return key;
}

export const projectAgentAliases: ReadonlyMap<string, string> = new Map([
  ["ante-desktop:antes", "ante-desktop:project-agents"],
  ["ante-desktop:ante-profiles", "ante-desktop:project-agent-profiles"],
]);

// A failed copy is retryable. Only use source keys while the copy is incomplete.
// A deliberately empty destination is still a newer choice.
export function pendingProfileValue(storage: Storage, target: string): string | null {
  if (storage.getItem(preferenceMarker)) return null;
  for (const [source, name] of oldPreferenceKeys) {
    if (name === target) return storage.getItem(source);
  }
  for (const [source, name] of prefixes) {
    if (target.startsWith(name)) {
      const key = source + target.slice(name.length);
      if (currentPreferenceName(key) === target) {
        const value = storage.getItem(key);
        if (value !== null) return value;
      }
    }
  }
  return null;
}

// Read older project maps in place. An extra copy can exceed the quota even
// if the final roster fits. Keep alias keys until the roster has been saved.
export function projectAgentValue(storage: Storage, key: string): string | null {
  const alias = projectAgentAliases.get(key);
  return (
    storage.getItem(key) ??
    pendingProfileValue(storage, key) ??
    (alias ? storage.getItem(alias) ?? pendingProfileValue(storage, alias) : null)
  );
}

// A failed first write must not let the workspace create an empty replacement.
// Keep only converted roster data, only in this window and only until a write wins.
const pendingRosters = new WeakMap<Storage, string>();
const importingNative = new WeakSet<Storage>();
export const removedDuringImport = "ante.desktop.removedDuringImport.v1";

// A retry can still discover agents the user never saw. Only explicit
// removals suppress a match. A rename or an automatic seed suppresses none.
export function pendingRemovals(raw: string | null): Set<string> {
  if (!raw) return new Set();
  const values: unknown = JSON.parse(raw);
  if (!Array.isArray(values) || !values.every((item) => typeof item === "string")) {
    throw new Error("Unable to read pending agent removals");
  }
  return new Set<string>(values);
}

export function trackRosterImport(storage: Storage, entries: [string, string][]) {
  if (entries.some(([name]) => currentPreferenceName(name) === "ante-desktop:ante-roster")) {
    importingNative.add(storage);
  }
}

export function finishRosterImport(storage: Storage) {
  importingNative.delete(storage);
  // A local profile copy can still be pending after the Mac import finishes.
  if (storage.getItem(removedDuringImport) && pendingProfileValue(storage, rosterKey) === null) {
    storage.removeItem(removedDuringImport);
  }
}

export function hasPendingRoster(storage: Storage): boolean {
  return importingNative.has(storage) || pendingProfileValue(storage, rosterKey) !== null;
}

export function rememberUnwrittenRoster(storage: Storage, value: string, error: unknown) {
  if (error instanceof DOMException && error.name === "QuotaExceededError") {
    pendingRosters.set(storage, value);
  }
}

export function profileRoster(storage: Storage): string | null {
  const stored = storage.getItem(rosterKey);
  if (stored === null) {
    return pendingProfileValue(storage, rosterKey) ?? pendingRosters.get(storage) ?? null;
  }
  pendingRosters.delete(storage);
  // While the disk is full, offer the same merged list that a successful retry will write.
  const failure = storage.getItem(failedMarker);
  if (failure && failure !== alreadyEmpty) {
    const previous = pendingProfileValue(storage, rosterKey);
    if (previous !== null) {
      try {
        return joinRosters(storage, previous, stored, true);
      } catch {
        // The upgrade still reports the bad removal record and retries on the next start.
        return stored;
      }
    }
  }
  return stored;
}

export function upgradePreference(key: string, raw: string): [string, string] {
  const current = currentPreferenceName(key);
  const shortcuts = current === "ante-desktop.keybindingOverrides";
  const backgrounds = current === "ante-desktop:project-chat-backgrounds";
  if (shortcuts || backgrounds) {
    try {
      const map: unknown = JSON.parse(raw);
      if (map && typeof map === "object" && !Array.isArray(map)) {
        const entries = Object.entries(map);
        const updated = new Map(entries);
        for (const [id, value] of entries) {
          let next = id;
          if (shortcuts && id === previousPreferences.toggle) next = "App: Toggle Ante";
          if (backgrounds && id.startsWith(PHONE_ANTE_PREFIX))
            next = "ante:" + id.slice(PHONE_ANTE_PREFIX.length);
          if (next === id) continue;
          if (!updated.has(next)) updated.set(next, value);
          updated.delete(id);
        }
        return [current, JSON.stringify(Object.fromEntries(updated))];
      }
    } catch {
      // Preserve malformed values for the normal preference reader to handle.
    }
  }
  return [current, raw];
}

/** The saved Antes, and those made while they were missing. */
function joinRosters(storage: Storage, old: string, current: string, retry: boolean): string {
  const excluded = pendingRemovals(storage.getItem(removedDuringImport));
  try {
    const saved: unknown = JSON.parse(current);
    // An empty list is a choice unless a failed copy left us running on defaults.
    if (!retry && Array.isArray(saved) && saved.length === 0) return current;
    return mergeRoster(JSON.parse(old), saved, excluded) ?? current;
  } catch {
    return current;
  }
}

/**
 * Run before modules snapshot local preferences. Leave rollback data untouched.
 * A newer value wins, unless the copy failed at the last start: the app then ran on
 * defaults and may have saved them. The Antes of both are kept in any case. A failed
 * write stays retryable. Never resurrect a key removed after a successful upgrade.
 */
export function upgradeProfileKeys(storage: Storage) {
  if (storage.getItem(preferenceMarker)) return;
  const failure = storage.getItem(failedMarker);
  const failed = failure !== null;
  const keepEmpty = failure === alreadyEmpty ||
    (!failed && /^\s*\[\s*\]\s*$/.test(storage.getItem(rosterKey) ?? ""));
  const source: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key && currentPreferenceName(key) !== key) source.push(key);
  }
  const written = new Map<string, { before: string | null; next: string }>();
  const targets = new Set<string>();
  try {
    for (const key of source) {
      const value = storage.getItem(key);
      if (value === null) continue;
      const [target, old] = upgradePreference(key, value);
      targets.add(target);
      const before = storage.getItem(target);
      if (target === rosterKey && keepEmpty && before !== null) continue;
      if (before !== null && target !== rosterKey && !failed) continue;
      const next = before !== null && target === rosterKey
        ? joinRosters(storage, old, before, failed)
        : old;
      if (next === before) continue;
      storage.setItem(target, next);
      written.set(target, { before, next });
    }
    storage.setItem(preferenceMarker, "1");
    // Another window can have failed meanwhile, and taken back what this one passed over.
    for (const target of targets) {
      if (storage.getItem(target) !== null) continue;
      storage.removeItem(preferenceMarker);
      throw new Error("Saved preferences changed while they were copied");
    }
    if (failed) storage.removeItem(failedMarker);
    if (storage.getItem("ante.desktop.legacyPreferences.v2")) finishRosterImport(storage);
  } catch (error) {
    // Another window has finished: what is there now belongs to it.
    if (storage.getItem(preferenceMarker)) throw error;
    // Preserve existing settings and any value another window has since updated. All copies go
    // first: with their room, what was there before fits again.
    const restore: [string, string][] = [];
    for (const [target, { before, next }] of written) {
      try {
        if (storage.getItem(target) !== next) continue;
        storage.removeItem(target);
        if (before !== null) restore.push([target, before]);
      } catch {
        // Keep trying the remaining keys, then report the original storage failure.
      }
    }
    for (const [target, before] of restore) {
      try {
        storage.setItem(target, before);
      } catch {
        // As above.
      }
    }
    try {
      storage.setItem(failedMarker, keepEmpty ? alreadyEmpty : "1");
    } catch {
      // Without room for this, there is none for the defaults either.
    }
    throw error;
  }
}

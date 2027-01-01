import previous from "./desktopCompatibility.json";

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

/**
 * Run before modules snapshot local preferences. Leave rollback data untouched.
 * A newer value wins and a failed write stays retryable. Never resurrect a key
 * removed after a successful upgrade.
 */
export function upgradeProfileKeys(storage: Storage) {
  if (storage.getItem(preferenceMarker)) return;
  const source: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key && currentPreferenceName(key) !== key) source.push(key);
  }
  for (const key of source) {
    const value = storage.getItem(key);
    if (value === null) continue;
    const [target, next] = upgradePreference(key, value);
    if (storage.getItem(target) === null) storage.setItem(target, next);
  }
  storage.setItem(preferenceMarker, "1");
}

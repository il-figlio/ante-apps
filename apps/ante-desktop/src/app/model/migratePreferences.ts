import {
  finishRosterImport,
  pendingRemovals,
  removedDuringImport,
  trackRosterImport,
  pendingProfileValue,
  projectAgentAliases,
  projectAgentValue,
  rememberUnwrittenRoster,
  upgradePreference,
} from "../../shared/lib/desktopUpgrade";
import { pathKey } from "../../shared/lib/paths";
import { agentId, mergeRoster, record } from "../../shared/lib/savedRoster";

const v1 = "ante.desktop.legacyPreferences.v1";
const marker = "ante.desktop.legacyPreferences.v2";
const roster = "ante-desktop:ante-roster";
const meta = "ante:ante-meta";
const open = "ante-desktop:open-ante";
const defaults = "ante-desktop.anteProviderDefaults.v1";

// Only these v1 preferences can be copied verbatim from the native reader.
const passthrough = new Set(
  `notesConfig notesEnabled projectRailOpen projectRailWidth collapsedProjectRailMode
   sessionSidebarOpen sessionSidebarFilters pinnedSessionsCollapsed reminderSessionsCollapsed
   sessionsShowArchived colorScheme themeHue themeSaturation themeDarkLightness accentColor
   workspaceTheme uiScale sidebarOpacity sidebarBlur sidebarTabOrder bodyGlass insetGlass
   insetLayout rightPanelOpen rightPanelTab rightPanelTabOrder rightPanelWidth sounds
   keybindingOverrides maskEmails transcriptLayout tabAnimationsEnabled fileViewMode fileTabMode
   diffPalette diffViewer changesView composerAutocorrect favoriteModels recentModels
   antesEnabled railAntesPinned gridArcadeEnabled anteMenuBarIcon`
    .split(/\s+/)
    .map((name) => `ante-desktop.${name}`),
);

function choice(value: unknown) {
  if (
    record(value) &&
    typeof value.provider === "string" &&
    value.provider &&
    typeof value.model === "string"
  )
    return { provider: value.provider, model: value.model };
}

function mergeSettings(key: string, old: unknown, next: unknown) {
  if (!record(old) || !record(next)) return null;
  if (key === meta) {
    for (const [id, entry] of Object.entries(old)) {
      if (
        agentId(id) &&
        !(id in next) &&
        record(entry) &&
        typeof entry.archived === "boolean"
      )
        next[id] = { archived: entry.archived };
    }
  } else {
    for (const tier of ["global", "chief"]) {
      const stored = choice(old[tier]);
      if (stored && !(tier in next)) next[tier] = stored;
    }
    const antes = "antes" in next ? next.antes : {};
    if (record(old.antes) && record(antes)) {
      for (const [id, entry] of Object.entries(old.antes)) {
        const stored = choice(entry);
        if (agentId(id) && !(id in antes) && stored) antes[id] = stored;
      }
      if (Object.keys(antes).length) next.antes = antes;
    }
  }
  return Object.keys(next).length ? JSON.stringify(next) : null;
}

function itemKey(key: string, item: unknown) {
  if (key === "ante-desktop.projectGroups")
    return (item as { id?: string } | null)?.id;
  const path =
    typeof item === "string" ? item : (item as { path?: string } | null)?.path;
  return typeof path === "string" && path ? pathKey(path) : undefined;
}

function currentPaths(storage: Storage, keys: string[]) {
  const paths = new Set<string>();
  for (const key of keys) {
    try {
      const items = JSON.parse(storage.getItem(key) ?? "[]");
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        const path = itemKey(key, item);
        if (path) paths.add(path);
      }
    } catch {
      // No usable paths in this list.
    }
  }
  return paths;
}

// A preview build may already have created a project list or per-project map.
// Keep current entries and their order. Never replace an existing scalar preference.
function mergedValue(
  key: string,
  current: string | null,
  previous: string,
  excluded?: Set<string>,
): string | null {
  try {
    switch (key) {
      case roster:
        return mergeRoster(JSON.parse(previous), JSON.parse(current ?? "[]"), excluded);
      case meta:
      case defaults:
        return mergeSettings(
          key,
          JSON.parse(previous),
          JSON.parse(current ?? "{}"),
        );
      case open:
        return current ?? (agentId(previous) ? previous : null);
      case "ante-desktop.projectLocations":
      case "ante-desktop.remote-projects.v2":
      case "ante-desktop.sessionFolders":
      case "ante-desktop.projectSidebarTabs.v1":
      case "ante-desktop.projectGroupAssignments": {
        if (current === null) return previous;
        const old = JSON.parse(previous);
        const next = JSON.parse(current);
        if (
          [old, next].every(
            (v) => v && typeof v === "object" && !Array.isArray(v),
          )
        ) {
          return JSON.stringify({ ...old, ...next });
        }
        break;
      }
      case "ante-desktop.projectRailOrder":
      case "ante-desktop.projectRailPinned":
      case "ante-desktop.projectGroups":
      case "ante-desktop.archivedProjects":
      case "ante-desktop.recentProjects": {
        const old = JSON.parse(previous);
        const next = JSON.parse(current ?? "[]");
        if (!Array.isArray(old) || !Array.isArray(next)) break;
        const seen = new Set(next.map((item: unknown) => itemKey(key, item)));
        for (const item of old) {
          const id = itemKey(key, item);
          if (
            typeof id === "string" &&
            id &&
            !seen.has(id) &&
            !excluded?.has(id)
          ) {
            next.push(item);
            seen.add(id);
          }
        }
        return JSON.stringify(next);
      }
      default:
        return current ?? (passthrough.has(key) ? previous : null);
    }
  } catch {
    // Unknown storage formats belong to the current app.
  }
  return current;
}

export async function migratePreferences(
  storage: Storage,
  read: () => Promise<[string, string][]>,
) {
  if (storage.getItem(marker)) return;
  let pendingRoster = false;
  const entries = await read();
  if (storage.getItem(marker)) return;
  if (!entries.length) {
    finishRosterImport(storage);
    return;
  }
  // Track the import even when an unrelated preference fails first.
  trackRosterImport(storage, entries);
  const repair = !!storage.getItem(v1);
  // Snapshot both sides before importing anything: current archives and reopens
  // take precedence regardless of the order SQLite returns the old lists in.
  const railKeys = [
    "ante-desktop.recentProjects",
    "ante-desktop.projectRailOrder",
    "ante-desktop.projectRailPinned",
  ];
  const archive = "ante-desktop.archivedProjects";
  const active = currentPaths(storage, railKeys);
  const archived = currentPaths(storage, [archive]);
  for (const [source, raw] of entries) {
    const [key, previous] = upgradePreference(source, raw);
    // v1 already handled every other allowlisted key. Replaying those would
    // bring back projects and preferences deleted since the first migration.
    if (repair && ![roster, meta, open, defaults].includes(key)) continue;
    const current = storage.getItem(key);
    if (key === roster) {
      // Complete conversion of the local roster or project maps first. Another
      // import must not fill an empty destination with a smaller, older list.
      if (current === null && (
        pendingProfileValue(storage, roster) !== null ||
        Array.from(projectAgentAliases.keys()).some((key) => projectAgentValue(storage, key) !== null)
      )) {
        pendingRoster = true;
        continue;
      }
    }
    const excluded = key === roster
      ? pendingRemovals(storage.getItem(removedDuringImport))
      : key === archive ? active : railKeys.includes(key) ? archived : undefined;
    const value = mergedValue(key, current, previous, excluded);
    if (value === null || current === value) continue;
    try {
      storage.setItem(key, value);
    } catch (error) {
      if (key === roster && current === null) rememberUnwrittenRoster(storage, value, error);
      throw error;
    }
  }
  if (pendingRoster) return;
  // A failed read or quota error leaves the migration retryable.
  if (!repair) storage.setItem(v1, "1");
  storage.setItem(marker, "1");
  finishRosterImport(storage);
}

import { storeItem } from "../../../shared/lib/storedChange";
import {
  resolveProjectLocation,
  type ProjectLocation,
} from "../../../platform/tauri/fs";
import { pathKey } from "../../../shared/lib/paths";
import {
  isLocalProject,
  normalizeProjectPath,
  sameProjectPath,
} from "./recents";

const KEY = "ante-desktop.projectLocations";

type StoredProjectLocation = {
  path: string;
  identity: string;
};

export type ProjectLocationSync = ProjectLocation & {
  moved: boolean;
};

function read(): Record<string, StoredProjectLocation> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const locations: Record<string, StoredProjectLocation> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object") continue;
      const candidate = value as Partial<StoredProjectLocation>;
      if (
        typeof candidate.path !== "string" ||
        !candidate.path ||
        typeof candidate.identity !== "string" ||
        !candidate.identity
      ) {
        continue;
      }
      locations[key] = {
        path: normalizeProjectPath(candidate.path),
        identity: candidate.identity,
      };
    }
    return locations;
  } catch {
    return {};
  }
}

function write(locations: Record<string, StoredProjectLocation>) {
  try {
    storeItem(KEY, JSON.stringify(locations));
  } catch {
    // private mode / quota
  }
}

function remember(
  locations: Record<string, StoredProjectLocation>,
  location: ProjectLocation,
) {
  const path = normalizeProjectPath(location.path);
  locations[pathKey(path)] = { path, identity: location.identity };
  write(locations);
}

/** Capture an identity without searching for a moved folder. */
export async function rememberProjectLocation(path: string): Promise<void> {
  const normalized = normalizeProjectPath(path);
  if (!isLocalProject(normalized)) return;
  const known = read()[pathKey(normalized)]?.identity;
  const location = await resolveProjectLocation(normalized);
  if (!location) return;
  // Forgotten or found elsewhere meanwhile: that stays.
  const locations = read();
  if (locations[pathKey(normalized)]?.identity === known) remember(locations, location);
}

/** Resolve a missing project among its former siblings and persist the result. */
export async function synchronizeProjectLocation(
  path: string,
): Promise<ProjectLocationSync | null> {
  const normalized = normalizeProjectPath(path);
  if (!isLocalProject(normalized)) {
    return { path: normalized, identity: "", moved: false };
  }
  const oldKey = pathKey(normalized);
  const known = read()[oldKey]?.identity;
  const location = await resolveProjectLocation(normalized, known);
  if (!location) return null;

  const resolved = normalizeProjectPath(location.path);
  const moved = !sameProjectPath(normalized, resolved);
  // Others were remembered or forgotten meanwhile. This one is only written if it was not.
  const locations = read();
  if (locations[oldKey]?.identity === known) {
    if (moved) delete locations[oldKey];
    remember(locations, { ...location, path: resolved });
  }
  return { ...location, path: resolved, moved };
}

export function forgetProjectLocation(path: string): void {
  const locations = read();
  const key = pathKey(normalizeProjectPath(path));
  if (!(key in locations)) return;
  delete locations[key];
  write(locations);
}

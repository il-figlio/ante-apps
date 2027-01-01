import {
  DESKTOP_SOURCE,
  roamFiles,
  type RoamSurface,
} from "../../../features/agent-app/model/desktopSource";
import { isLocalProject } from "../../../features/projects/model/recents";
import type { RoamAppearance } from "../../../features/settings/model/roamAppearance";
import { statFiles } from "../../../platform/tauri/fs";
import { joinPath } from "../../../shared/lib/paths";

// A single metadata check for the part the user picked. Support both
// repository roots without crawling the workspace or looking in a parent.
export async function findRoamSource(cwd: string, surface: RoamSurface) {
  if (!isLocalProject(cwd)) return null;
  const files = roamFiles(surface);
  const candidates = [DESKTOP_SOURCE.root + "/", ""].map((prefix) =>
    files.map((file) => prefix + file),
  );
  const paths = candidates.flat().map((file) => joinPath(cwd, file));
  const stats = await statFiles(paths);
  const present = new Set(
    stats.filter((stat) => stat.mtimeMs != null).map((stat) => stat.path),
  );
  return (
    candidates.find((group) =>
      group.every((file) => present.has(joinPath(cwd, file))),
    ) ?? null
  );
}

export function roamDraft(
  surface: RoamSurface,
  file: string,
  { width, spacing }: RoamAppearance,
) {
  return [
    `Help me change the Roam ${surface.toLowerCase()} (${width} width, ${spacing} spacing).`,
    `Start in ${file}. Keep other layouts unchanged.`,
    "",
    "I’d like to ",
  ].join("\n");
}

export const ROAM_PLUGIN_DRAFT = [
  "Plan a panel plugin for this project using the Ante Desktop plugin guide.",
  "Show me the plan before creating or enabling anything.",
  "",
  "My panel should ",
].join("\n");

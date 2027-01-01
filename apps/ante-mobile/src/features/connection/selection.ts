import { selectedAnteIds } from "./anteIdentity";

export type MobileSelection = { projectIds: string[]; anteIds: string[] };

/**
 * Keep saved Ante selections even if a build disables the picker.
 */
export const ANTES_ENABLED = true;
export function normalizeSelection(value: unknown): MobileSelection | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  const anteIds = selectedAnteIds(item);
  if (!Array.isArray(item.projectIds) || !Array.isArray(anteIds))
    return null;
  const ids = (values: unknown[]) => [
    ...new Set(
      values.filter((value): value is string => typeof value === "string"),
    ),
  ];
  return { projectIds: ids(item.projectIds), anteIds: ids(anteIds) };
}
export function selectedWorkspace<
  T extends {
    projects: { id: string }[];
    antes: { id: string }[];
    sessions: { projectId: string; anteId?: string }[];
  },
>(catalog: T, selection: MobileSelection | null) {
  const projects = new Set(selection?.projectIds ?? []);
  const antes = new Set(ANTES_ENABLED ? (selection?.anteIds ?? []) : []);
  return {
    ...catalog,
    projects: catalog.projects.filter((project) => projects.has(project.id)),
    antes: catalog.antes.filter((ante) => antes.has(ante.id)),
    sessions: catalog.sessions.filter(
      (session) =>
        projects.has(session.projectId) ||
        (!!session.anteId && antes.has(session.anteId)),
    ),
  };
}

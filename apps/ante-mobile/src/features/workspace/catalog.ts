import type { Catalog } from "@/features/connection/ConnectionProvider";

const text = (value: unknown): value is string => typeof value === "string";

/** The rows a screen can draw: those with an ID and every string in `needs`. The same array when all are. */
function rows<T>(value: T[], needs: string[], repair: (row: T) => T = (row) => row): T[] {
  if (!Array.isArray(value)) return [];
  const kept = value
    .filter((row) => {
      const fields = row as Record<string, unknown> | null;
      return !!fields && typeof fields === "object" && !!fields.id && needs.every((name) => text(fields[name]));
    })
    .map(repair);
  return kept.length === value.length && kept.every((row, index) => row === value[index]) ? value : kept;
}

/**
 * The catalog without the entries a screen would throw on. One bad project, Ante or session from a host
 * is left out rather than taking the whole app down with it. The same object when nothing is wrong.
 */
export function wellFormedCatalog(catalog: Catalog): Catalog {
  const projects = rows(catalog.projects, ["id", "name", "path"]);
  const antes = rows(catalog.antes, ["id", "name"], (ante) =>
    Array.isArray(ante.projectIds) && text(ante.lastMessage)
      ? ante
      : {
          ...ante,
          projectIds: Array.isArray(ante.projectIds) ? ante.projectIds : [],
          lastMessage: text(ante.lastMessage) ? ante.lastMessage : "",
        },
  );
  const sessions = rows(catalog.sessions, ["id", "projectId", "title"], (session) =>
    text(session.model) && text(session.branch)
      ? session
      : {
          ...session,
          model: text(session.model) ? session.model : "",
          branch: text(session.branch) ? session.branch : "",
        },
  );
  const methods = catalog.supportedMethods;
  const supportedMethods = Array.isArray(methods) ? methods : undefined;
  return projects === catalog.projects && antes === catalog.antes && sessions === catalog.sessions &&
    supportedMethods === methods
    ? catalog
    : { ...catalog, projects, antes, sessions, supportedMethods };
}

/** Whether the host serves `method`. One that publishes no list is taken to serve everything. */
export function hostSupports(catalog: Pick<Catalog, "supportedMethods">, method: string): boolean {
  return catalog.supportedMethods?.includes(method) ?? true;
}

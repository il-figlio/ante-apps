export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function agentId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9-]+$/.test(id);
}

// ensureWorkspaceAgent runs even when the original import missed the roster.
// Only its untouched seed can be replaced, never a newer session or edit.
function placeholder(item: unknown) {
  return (
    record(item) &&
    item.id === "ante-workspace" &&
    item.builtin === true &&
    item.mascot === "invader" &&
    item.color === "#EA5518" &&
    Array.isArray(item.projects) &&
    !item.projects.length &&
    Object.keys(item).length === 5
  );
}

/** The saved list `next` with the Antes of `old` that it lacks. Null when neither has any. */
export function mergeRoster(old: unknown, next: unknown, excluded?: Set<string>) {
  if (!Array.isArray(old) || !Array.isArray(next)) return null;
  // A seed alone carries no rail ordering preference.
  if (
    next.length === 1 &&
    placeholder(next[0]) &&
    old.some((item) => item?.id === next[0].id)
  )
    next.pop();
  const positions = new Map(next.map((item, i) => [item?.id, i]));
  // A converted per-project entry gets a fresh ID but keeps its conversation.
  const converted = new Set(
    next.filter((item) => item?.legacyProject && item.sessionId).map((item) => item.sessionId),
  );
  for (const item of old) {
    if (!record(item) || !agentId(item.id) || excluded?.has(item.id)) continue;
    const index = positions.get(item.id);
    if (
      index === undefined &&
      agentId(item.sessionId) &&
      (converted.has(item.sessionId) || excluded?.has(`session:${item.sessionId}`))
    ) continue;
    if (index !== undefined && !placeholder(next[index])) {
      const current = next[index];
      if (!current.sessionId && agentId(item.sessionId)) current.sessionId = item.sessionId;
      continue;
    }
    // Copy only Ante fields, not arbitrary nested state from the source.
    const agent: Record<string, unknown> = { id: item.id };
    if (agentId(item.sessionId)) agent.sessionId = item.sessionId;
    for (const field of [
      "name",
      "mascot",
      "color",
      "instructions",
      "legacyProject",
    ])
      if (typeof item[field] === "string") agent[field] = item[field];
    for (const field of [
      "builtin",
      "showStartedSessionsInSidebar",
      "useSidebarFolders",
    ])
      if (typeof item[field] === "boolean") agent[field] = item[field];
    if (Array.isArray(item.projects))
      agent.projects = item.projects.filter((path) => typeof path === "string" && path);
    const position = index ?? next.length;
    positions.set(item.id, position);
    next[position] = agent;
  }
  return next.length ? JSON.stringify(next) : null;
}

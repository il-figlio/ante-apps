/**
 * The page each session last asked the preview pane to show (`preview.open`),
 * kept as that session's output so its card can offer "Preview" later, even
 * when the session was in the background and the pane was left alone.
 * In memory only: a restart forgets it, like the pane itself.
 */
export type SessionPreview = { url: string; at: number };

const MAX_SESSIONS = 200;
const previews = new Map<string, SessionPreview>();
const listeners = new Set<() => void>();
let version = 0;

function changed() {
  version += 1;
  for (const listener of [...listeners]) listener();
}

export function recordSessionPreview(
  sessionId: string,
  url: string,
  at = Date.now(),
): SessionPreview {
  const entry = { url, at };
  // Re-inserting keeps the map ordered oldest first, so eviction is cheap.
  previews.delete(sessionId);
  previews.set(sessionId, entry);
  while (previews.size > MAX_SESSIONS) {
    const oldest = previews.keys().next().value;
    if (oldest === undefined) break;
    previews.delete(oldest);
  }
  changed();
  return entry;
}

export function sessionPreview(sessionId: string): SessionPreview | undefined {
  return previews.get(sessionId);
}

export function subscribeSessionPreviews(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Changes whenever any session's preview does; for useSyncExternalStore. */
export function sessionPreviewsVersion(): number {
  return version;
}

/** Tests only. */
export function clearSessionPreviews() {
  previews.clear();
  changed();
}

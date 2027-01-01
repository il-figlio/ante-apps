/** The app sets what must happen first; without it (it never started) the window just reloads. */
let handler: () => Promise<void> = async () => window.location.reload();

export function setReloadHandler(next: () => Promise<void>): void {
  handler = next;
}

/** The one way to reload the window: what is not saved yet is saved first, or asked about. */
export function requestReload(): Promise<void> {
  return handler();
}

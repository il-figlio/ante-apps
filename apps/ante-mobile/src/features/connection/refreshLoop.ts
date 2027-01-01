import type { AppStateStatus } from "react-native";

/** How often the desktop's workspace is asked for while the app is in view. */
export const ACTIVE_POLL_MS = 5_000;
/**
 * While the app is `inactive` or in the `background`. iOS suspends the app's
 * JavaScript a few seconds to roughly half a minute after it leaves the
 * screen, and nothing here tries to prevent that; until then a slower poll
 * lets a session that finishes or needs an answer be seen, and alerted on.
 * Without push, that short window is all a backgrounded phone has.
 */
export const AWAY_POLL_MS = 8_000;

type AppStateSource = {
  readonly currentState: AppStateStatus;
  addEventListener: (
    type: "change",
    listener: (state: AppStateStatus) => void,
  ) => { remove: () => void };
};

/**
 * Asks for the workspace at once and then on a timer, at the pace the app's
 * state calls for, and again each time it changes state: coming back to the
 * front, or leaving it (to catch whatever happened since the last poll).
 * Returns the function that stops it.
 */
export function startRefreshLoop(
  refresh: () => Promise<unknown>,
  appState: AppStateSource,
): () => void {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const poll = async () => {
    await refresh();
    if (disposed) return;
    timer = setTimeout(
      () => void poll(),
      appState.currentState === "active" ? ACTIVE_POLL_MS : AWAY_POLL_MS,
    );
  };
  void poll();
  const subscription = appState.addEventListener("change", () => {
    void refresh();
  });
  return () => {
    disposed = true;
    clearTimeout(timer);
    subscription.remove();
  };
}

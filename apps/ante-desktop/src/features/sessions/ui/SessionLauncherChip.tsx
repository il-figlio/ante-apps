import { CornerDownRight } from "../../../shared/ui/icons";

/** What a launched session's header says about who started it. */
export type SessionLauncherLink = {
  /** The agent's name or the launching session's title. */
  label: string;
  /** Goes back to the launching turn; absent when the launcher is gone. */
  onOpen?: () => void;
};

/**
 * "Started by <agent>" on a session an agent or another session started, the
 * way back to where it was launched. A launcher that is gone reads as plain
 * text, with nothing to click.
 */
export function SessionLauncherChip({ label, onOpen }: SessionLauncherLink) {
  const content = (
    <>
      <CornerDownRight
        className="size-3.5 shrink-0 text-content/45"
        strokeWidth={1.75}
      />
      <span className="shrink-0 text-content/50">Started by</span>
      <span className="min-w-0 truncate text-content/80">{label}</span>
    </>
  );
  const shape =
    "flex w-fit max-w-full min-w-0 items-center gap-1 rounded-full px-2 py-0.5 font-sans text-[12px]";
  return onOpen ? (
    <button
      type="button"
      data-session-launcher
      aria-label={`Started by ${label}. Go back to where it was started`}
      title={`Back to ${label}`}
      onClick={onOpen}
      className={`${shape} transition-colors hover:bg-content/8 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent`}
    >
      {content}
    </button>
  ) : (
    <span data-session-launcher data-launcher-gone className={shape}>
      {content}
    </span>
  );
}

/**
 * Scrolls the launching turn's card for `sessionId` into view once the
 * agent's transcript has rendered it. Gives up quietly after ~1 s (the turn
 * may be on an older page that is not loaded).
 */
export function revealLaunchCard(sessionId: string, attempts = 60): void {
  if (typeof document === "undefined") return;
  const selector = `[data-launched-session="${CSS.escape(sessionId)}"]`;
  const step = (left: number) => {
    const card = document.querySelector<HTMLElement>(selector);
    if (card) {
      card.scrollIntoView({ block: "center" });
      card.focus({ preventScroll: true });
      return;
    }
    if (left > 0) requestAnimationFrame(() => step(left - 1));
  };
  step(attempts);
}

import { useEffect } from "react";
import { createPortal } from "react-dom";
import { LAYER } from "../../shared/lib/layers";
import { X } from "../../shared/ui/icons";

/** How long a failed menu bar quick action stays on screen. */
export const MENU_BAR_ERROR_MS = 8000;

/**
 * Shows why a menu bar quick action failed (I-4), e.g. the automation was
 * deleted or is paused. Dismissed by its button or after MENU_BAR_ERROR_MS.
 */
export function MenuBarActionError({
  message,
  onDismiss,
}: {
  message: string | null;
  onDismiss: () => void;
}) {
  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(onDismiss, MENU_BAR_ERROR_MS);
    return () => window.clearTimeout(timer);
    // A new message restarts the timer; onDismiss may change every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [message]);
  if (!message) return null;
  return createPortal(
    <div
      style={{ zIndex: LAYER.toast }}
      className="fixed bottom-12 right-3 w-[min(340px,calc(100vw-24px))]"
    >
      <section
        role="alert"
        aria-label="Menu bar action failed"
        className="flex items-start gap-2 rounded-xl border border-content/10 bg-surface p-3 text-[12px] text-content shadow-xl"
      >
        <div className="min-w-0 flex-1">
          <div className="font-semibold">Menu bar action failed</div>
          <div className="mt-0.5 break-words text-content/70">{message}</div>
        </div>
        <button type="button" aria-label="Dismiss" onClick={onDismiss}>
          <X className="size-3.5" />
        </button>
      </section>
    </div>,
    document.body,
  );
}

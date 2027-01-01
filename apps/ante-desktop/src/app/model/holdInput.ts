import { LAYER } from "../../shared/lib/layers";

/** Longer than any step that holds the input. Then it comes back by itself, whatever became of that step. */
export const HOLD_LIMIT_MS = 15_000;
/** Most saves are over by then, and a note that only flashes says nothing. */
const NOTE_DELAY_MS = 250;

type Timer = ReturnType<typeof setTimeout>;
let held: { focused: Element | null; note: HTMLElement; show: Timer; limit?: Timer } | null = null;

/**
 * Takes no input in the workspace while the last save before the window goes is under way: what is typed or sent
 * after it would go with the window. Dialogs are outside `#root`, so one that is open or opens can be answered.
 * Called again, the time starts over.
 */
export function holdInput(onLimit?: () => void): void {
  if (!held) {
    const note = document.createElement("div");
    note.setAttribute("role", "status");
    note.dataset.testid = "saving-before-leaving";
    note.className =
      "fixed left-1/2 top-3 -translate-x-1/2 rounded-md border border-content/10 bg-background-base px-3 py-1.5 text-[12px] text-content shadow-xl";
    note.style.zIndex = String(LAYER.submenu);
    note.textContent = "Ante Desktop is saving…";
    held = {
      focused: document.activeElement,
      note,
      show: setTimeout(() => document.body.append(note), NOTE_DELAY_MS),
    };
    document.getElementById("root")?.setAttribute("inert", "");
  }
  clearTimeout(held.limit);
  held.limit = setTimeout(() => {
    giveInputBack();
    onLimit?.();
  }, HOLD_LIMIT_MS);
}

export function giveInputBack(): void {
  if (!held) return;
  const { focused, note, show, limit } = held;
  held = null;
  clearTimeout(show);
  clearTimeout(limit);
  note.remove();
  document.getElementById("root")?.removeAttribute("inert");
  // Not when a dialog has the focus by now.
  const now = document.activeElement;
  if (focused instanceof HTMLElement && focused.isConnected && (!now || now === document.body)) focused.focus();
}

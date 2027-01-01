import { ask } from "@tauri-apps/plugin-dialog";

let open = false;

/**
 * Asks before something is deleted. Only a click on `okLabel` is a yes: an error is a no, and so is a second question
 * while one is open. Never `window.confirm`: the dialog plugin replaces it by a function that returns a promise, which
 * counts as true at once, and shows nothing.
 */
export async function askFirst(question: string, okLabel = "Delete"): Promise<boolean> {
  if (open) return false;
  open = true;
  try {
    return (await ask(question, { title: "Ante Desktop", kind: "warning", okLabel, cancelLabel: "Cancel" })) === true;
  } catch {
    return false;
  } finally {
    open = false;
  }
}

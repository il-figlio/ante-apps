import { isFilesystemTab, type FilePaneTab } from "../../workspace/model/layout";
import { editCount } from "./editorDrafts";
import { fileWritesSettled } from "./fileWrites";

/**
 * Asks before files and terminals close. `files` is read again after every answer, and what was edited or opened
 * while something was asked or looked up is asked about too. On true nothing has happened since the last look, so
 * close at once, and from the tabs as they are then.
 */
export async function closingConfirmed(input: {
  files: () => FilePaneTab[];
  dirty: (fileId: string) => boolean;
  discard: () => Promise<boolean>;
  closeTerminals: (terminals: FilePaneTab[]) => Promise<boolean>;
  /** Terminals asked about before. */
  confirmed?: Iterable<string>;
}): Promise<boolean> {
  const terminalsAsked = new Set(input.confirmed);
  let asked: number | undefined;
  // Closed right after a save: that is no reason to ask, unless it takes long.
  if (input.files().some((file) => isFilesystemTab(file) && input.dirty(file.id))) await fileWritesSettled();
  for (;;) {
    const files = input.files();
    if (asked !== editCount() && files.some((file) => isFilesystemTab(file) && input.dirty(file.id))) {
      asked = editCount();
      if (!(await input.discard())) return false;
      continue;
    }
    const terminals = files.filter((file) => file.terminal && !terminalsAsked.has(file.id));
    if (terminals.length === 0) return true;
    if (!(await input.closeTerminals(terminals))) return false;
    for (const terminal of terminals) terminalsAsked.add(terminal.id);
  }
}

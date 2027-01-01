import { listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";

export const HOOKS_SKIPPED_NOTE =
  "Ante commits here without this project’s own Git hooks, because a phone session may have changed what they run. If a hook has to run, commit in a terminal.";

/** The app says once per project and run that a commit left the hooks out. The note stays for as long as the panel does. */
export function useHooksSkipped(cwd: string): string | null {
  const [skippedIn, setSkippedIn] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<{ cwd: string }>("ante-desktop:git-hooks-skipped", (event) => {
      if (event.payload.cwd === cwd) setSkippedIn(cwd);
    })
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [cwd]);

  return skippedIn === cwd ? HOOKS_SKIPPED_NOTE : null;
}

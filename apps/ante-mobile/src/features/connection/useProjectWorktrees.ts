import { useEffect, useState } from "react";
import type { Worktree } from "@/features/workspace/types";
import { useConnection } from "./ConnectionProvider";
import { isLive, leaseFor, onHostClosed } from "./hostWrites";
/** The last list read for each project, shown at once while it is read again. */
const lastRead = new Map<string, Worktree[]>();
onHostClosed(() => lastRead.clear());
/**
 * The project's other worktrees, fetched once per screen for the workspace
 * menu. `loaded` once there is a list to go by, from this read or the last.
 * Read only once `enabled`; until then the last list stands.
 */
export function useProjectWorktrees(projectId: string, enabled = true) {
  const { command, pairing } = useConnection();
  const desktop = pairing?.desktop.fingerprint;
  const key = `${desktop}\n${projectId}`;
  const [worktrees, setWorktrees] = useState(() => lastRead.get(key));
  // Another project's worktrees aren't these; drop them rather than list them meanwhile.
  const [shown, setShown] = useState(key);
  if (shown !== key) {
    setShown(key);
    setWorktrees(lastRead.get(key));
  }
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    // A read the desktop's Forget or Disconnect overtook mustn't put its answer back in memory.
    const lease = leaseFor(desktop);
    command<{ worktrees: Worktree[] }>("project.worktrees", { projectId })
      .then((value) => {
        if (!desktop || isLive(lease)) lastRead.set(key, value.worktrees);
        if (!disposed) setWorktrees(value.worktrees);
      })
      // An older desktop doesn't answer this; the menu then offers no existing ones.
      .catch(() => {
        if (!disposed) setWorktrees((current) => current ?? []);
      });
    return () => {
      disposed = true;
    };
  }, [key, desktop, projectId, command, enabled]);
  return { worktrees: worktrees ?? [], loaded: worktrees !== undefined };
}

import { useCallback, useEffect, useState } from "react";
import { AppState } from "react-native";
import type { ChangedFile } from "@/features/workspace/types";
import { hostSupports } from "@/features/workspace/catalog";
import { useConnection } from "./ConnectionProvider";
import { isLive, leaseFor, onHostClosed } from "./hostWrites";
type Changes = { branch: string; files: ChangedFile[]; worktreePath?: string };
/** The last changes read for each working copy, so a screen moved to shows
 *  them at once while it reads them again. */
const lastRead = new Map<string, Changes>();
onHostClosed(() => lastRead.clear());
const keyFor = (desktop: string | undefined, projectId: string, worktreePath?: string) =>
  `${desktop}\n${projectId}\n${worktreePath ?? ""}`;
/** The project checkout's changes, or a worktree's when given its path. */
export function useProjectChanges(projectId: string, enabled: boolean, worktreePath?: string) {
  const { command, pairing, catalog } = useConnection();
  // A Box has no project.changes: asking again every few seconds would only repeat its refusal.
  const served = hostSupports(catalog, "project.changes");
  const desktop = pairing?.desktop.fingerprint;
  const key = keyFor(desktop, projectId, worktreePath);
  const [result, setResult] = useState<Changes | null>(() => lastRead.get(key) ?? null);
  const [error, setError] = useState<string | null>(null);
  // Bumped to read again at once, say after a commit.
  const [nonce, setNonce] = useState(0);
  // Another working copy's (or project's) changes aren't these; clear them rather than show them meanwhile.
  const [shown, setShown] = useState(key);
  if (shown !== key) {
    setShown(key);
    setResult(lastRead.get(key) ?? null);
    setError(null);
  }
  useEffect(() => {
    if (!enabled || !served) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (AppState.currentState === "active") {
        // A read the desktop's Forget or Disconnect overtook mustn't put its answer back in memory.
        const lease = leaseFor(desktop);
        try {
          const value = await command<Changes>("project.changes", {
            projectId,
            ...(worktreePath ? { worktreePath } : {}),
          });
          // A desktop that predates worktrees answers with the checkout's
          // changes; say so rather than show them as the worktree's.
          if (value.worktreePath !== worktreePath)
            throw new Error("Update or reload Ante Desktop on your desktop to see this worktree's changes.");
          // Unchanged, the screen showing them needn't render again.
          const before = lastRead.get(key);
          const same = !!before && JSON.stringify(before) === JSON.stringify(value);
          if (!same && (!desktop || isLive(lease))) lastRead.set(key, value);
          if (!disposed) {
            setResult(same ? before : value);
            setError(null);
          }
        } catch (reason) {
          if (!disposed)
            setError(reason instanceof Error ? reason.message : String(reason));
        }
      }
      if (!disposed) timer = setTimeout(() => void poll(), 10000);
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [key, desktop, projectId, enabled, served, worktreePath, command, nonce]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { result, error: served ? error : "This host doesn’t show changes.", reload };
}

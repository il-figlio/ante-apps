import { useCallback, useEffect, useState } from "react";
import { AppState } from "react-native";
import { hostSupports } from "@/features/workspace/catalog";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { useConnection } from "./ConnectionProvider";
import { isLive, leaseFor, onHostClosed } from "./hostWrites";
import { pollGitAction } from "./gitPoll";

/** How the working copy's branch stands, for the commit sheet's actions. */
export type GitStatus = {
  branch: string;
  files: number;
  remote: boolean;
  upstream: boolean;
  defaultBranch: string;
  ahead: number;
  behind: number;
  aheadOfDefault: number;
  /** Whether the desktop can write a commit message here; not for remote projects. */
  canGenerate: boolean;
  /** The branch's open pull request. */
  pr: { number: number; url: string } | null;
};

export type GitAction =
  | { action: "stage" | "unstage"; paths: string[] }
  | { action: "stageAll" | "unstageAll" }
  | { action: "generate" }
  | { action: "commit"; message: string };

/** The last status read for each working copy, shown at once while it is read again. */
const lastRead = new Map<string, GitStatus>();
onHostClosed(() => lastRead.clear());

/**
 * The branch status behind the commit sheet, read while `enabled`, and a way to
 * run its actions on the desktop. Generating a message or pushing can take
 * longer than a request may, so an action is asked for again under the same ID
 * until the desktop has its answer.
 */
export function useProjectGit(
  projectId: string,
  enabled: boolean,
  worktreePath?: string,
  /** The composer's harness, which writes commit messages and pull requests. */
  harness?: string,
) {
  const { command, pairing, catalog } = useConnection();
  // A Box has no project.git: asking again every few seconds would only repeat its refusal.
  const served = hostSupports(catalog, "project.git");
  const { durable } = useWorkspace();
  const scope = worktreePath ? { projectId, worktreePath } : { projectId };
  const desktop = pairing?.desktop.fingerprint;
  const scopeKey = `${desktop}\n${projectId}\n${worktreePath ?? ""}`;
  const [status, setStatus] = useState<GitStatus | null>(() => lastRead.get(scopeKey) ?? null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [shown, setShown] = useState(scopeKey);
  if (shown !== scopeKey) {
    setShown(scopeKey);
    setStatus(lastRead.get(scopeKey) ?? null);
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
          const value = await command<GitStatus>("project.git", {
            projectId,
            ...(worktreePath ? { worktreePath } : {}),
          });
          if (!desktop || isLive(lease)) lastRead.set(scopeKey, value);
          if (!disposed) {
            setStatus(value);
            setError(null);
          }
        } catch (reason) {
          if (!disposed) setError(reason instanceof Error ? reason.message : String(reason));
        }
      }
      if (!disposed) timer = setTimeout(() => void poll(), 10000);
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [scopeKey, desktop, projectId, enabled, served, worktreePath, command, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  // N3: the action's ID is the durable command identity's, so a tap after an error (a dropped
  // link, "still running") asks about the same job instead of starting a second one.
  const run = async (action: GitAction) => {
    const params = { ...scope, ...(harness ? { harness } : {}), ...action };
    return durable("project.gitAction", params, (id) =>
      pollGitAction(
        () => command<{ pending?: boolean; message?: string; url?: string }>("project.gitAction", params, id),
      ),
    );
  };

  return { status, error: served ? error : "This host doesn’t offer Git actions.", reload, run, scopeKey };
}

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { LAYER } from "../../../shared/lib/layers";
import { X } from "../../../shared/ui/icons";
import { visible } from "../../mobile/model/phoneToolApprovals";
import {
  applySetupEvent,
  approveSetupScript,
  type SetupEvent,
  type SetupNotice,
} from "../model/worktreeSetup";

/**
 * Reports `.ante/worktree-setup` runs (G-5): running, finished, or failed
 * with a button to reveal the log. A failure never removes the worktree.
 * A script the user has not approved for this project (or one that changed)
 * waits: "Review and run" shows its path and first lines, then approves and
 * runs it for that worktree.
 */
export function WorktreeSetupNotice() {
  const [notices, setNotices] = useState<SetupNotice[]>([]);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [approveError, setApproveError] = useState<{
    worktree: string;
    message: string;
  } | null>(null);

  const approve = (notice: SetupNotice) => {
    setApproveError(null);
    approveSetupScript(notice)
      .then(() => setReviewing(null))
      .catch((reason: unknown) =>
        setApproveError({ worktree: notice.worktree, message: String(reason) }),
      );
  };

  useEffect(() => {
    let stop: (() => void) | undefined;
    let disposed = false;
    void listen<SetupEvent>("worktree-setup", (event) =>
      setNotices((prev) => applySetupEvent(prev, event.payload)),
    )
      .then((unlisten) => {
        if (disposed) unlisten();
        else stop = unlisten;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      stop?.();
    };
  }, []);

  useEffect(() => {
    const timers = notices
      .filter((notice) => notice.status === "succeeded")
      .map((notice) =>
        window.setTimeout(
          () =>
            setNotices((prev) =>
              prev.filter((n) => n.worktree !== notice.worktree),
            ),
          6000,
        ),
      );
    return () => timers.forEach(window.clearTimeout);
  }, [notices]);

  if (!notices.length) return null;
  return createPortal(
    <div
      style={{ zIndex: LAYER.toast }}
      className="fixed bottom-12 right-3 flex w-[min(340px,calc(100vw-24px))] flex-col gap-2"
    >
      {notices.map((notice) => (
        <section
          key={notice.worktree}
          role="status"
          aria-label="Worktree setup"
          className="rounded-xl border border-content/10 bg-surface p-3 text-[12px] text-content shadow-xl"
        >
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <div className="font-semibold">{notice.message}</div>
              <div className="mt-0.5 truncate text-content/60">
                {visible(notice.worktree)}
              </div>
              {notice.status === "needs-approval" &&
              reviewing !== notice.worktree ? (
                <button
                  type="button"
                  className="mt-1.5 underline"
                  onClick={() => {
                    setApproveError(null);
                    setReviewing(notice.worktree);
                  }}
                >
                  Review and run
                </button>
              ) : null}
              {notice.status === "needs-approval" &&
              reviewing === notice.worktree ? (
                <div className="mt-2" data-setup-review="">
                  <div className="break-all font-mono text-[11px] text-content/60">
                    {visible(notice.scriptPath ?? "")}
                  </div>
                  <pre className="mt-1 max-h-56 overflow-auto rounded bg-content/5 p-2 font-mono text-[11px] whitespace-pre text-content/80 select-text">
                    {visible(notice.preview ?? "")}
                  </pre>
                  <div className="mt-2 flex gap-2">
                    <button
                      type="button"
                      className="rounded-md border border-content/15 px-2 py-1 hover:bg-content/5"
                      onClick={() => approve(notice)}
                    >
                      Approve and run
                    </button>
                    <button
                      type="button"
                      className="rounded-md px-2 py-1 text-content/60 hover:bg-content/5"
                      onClick={() => setReviewing(null)}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : null}
              {approveError?.worktree === notice.worktree ? (
                <div role="alert" className="mt-1.5 text-red-400">
                  {approveError.message}
                </div>
              ) : null}
              {notice.logPath && notice.status !== "started" ? (
                <button
                  type="button"
                  className="mt-1.5 underline"
                  onClick={() =>
                    void invoke("reveal_path", { path: notice.logPath })
                  }
                >
                  View log
                </button>
              ) : null}
            </div>
            {notice.status !== "started" ? (
              <button
                type="button"
                aria-label="Dismiss"
                onClick={() =>
                  setNotices((prev) =>
                    prev.filter((n) => n.worktree !== notice.worktree),
                  )
                }
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
        </section>
      ))}
    </div>,
    document.body,
  );
}

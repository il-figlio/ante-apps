import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { appLog } from "../../../integrations/harness/core/appLog";
import { openPathWithDefaultApp } from "../../../platform/tauri/fs";
import { LAYER } from "../../../shared/lib/layers";

type FreezeNotice = { at: number; waitedMs: number; logPath: string | null };

/**
 * One-time, non-modal notice after the app restarted itself because its main
 * thread was blocked (see `src-tauri/src/freeze_recovery.rs`). The backend
 * hands the marker out once, so a later launch never shows it again.
 */
export function FreezeRecoveryNotice() {
  const [notice, setNotice] = useState<FreezeNotice | null>(null);

  useEffect(() => {
    let live = true;
    try {
      if (typeof isTauri !== "function" || !isTauri()) return;
    } catch {
      return;
    }
    invoke<FreezeNotice | null>("app_take_freeze_notice")
      .then((taken) => {
        if (!live || !taken) return;
        appLog("watchdog.freeze_recovery_shown", { waited_ms: taken.waitedMs });
        setNotice(taken);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);

  if (!notice) return null;
  return createPortal(
    <section
      role="status"
      aria-label="Recovered from a freeze"
      data-freeze-recovery-notice=""
      style={{ zIndex: LAYER.toast }}
      className="fixed bottom-3 left-3 w-[min(340px,calc(100vw-24px))] rounded-xl border border-content/10 bg-background-base px-3 py-3 text-content shadow-xl"
    >
      <p className="text-[13px] font-semibold">
        Ante Desktop recovered from a freeze
      </p>
      <p className="mt-1 text-[12px] leading-relaxed text-content/60">
        The app stopped responding for {Math.round(notice.waitedMs / 1000)}s and
        restarted itself. Your chats are saved.
      </p>
      <div className="mt-3 flex justify-end gap-2">
        {notice.logPath ? (
          <button
            type="button"
            className="rounded-md px-2.5 py-1.5 text-[12px] text-content/60 hover:bg-content/10 hover:text-content"
            onClick={() =>
              void openPathWithDefaultApp(notice.logPath!).catch(() => undefined)
            }
          >
            Open log
          </button>
        ) : null}
        <button
          type="button"
          className="rounded-md bg-content/10 px-2.5 py-1.5 text-[12px] font-medium hover:bg-content/15"
          onClick={() => setNotice(null)}
        >
          Dismiss
        </button>
      </div>
    </section>,
    document.body,
  );
}

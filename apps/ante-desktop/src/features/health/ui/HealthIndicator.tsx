import { useMemo, useRef, useState } from "react";
import { Modal } from "../../../shared/ui/Modal";
import { Popover } from "../../../shared/ui/Popover";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { SupportBundleDialog } from "../../diagnostics";
import { requestAddToChat } from "../../sessions/model/quoteDraft";
import { fetchHealthSnapshot, fetchLogPreview, runHealthAction } from "../model/healthApi";
import {
  summarizeHealth,
  type EngineSession,
  type HealthAction,
  type HealthLevel,
  type HealthSnapshot,
} from "../model/healthModel";
import { useHealthSnapshot } from "../model/useHealthSnapshot";

const ACTION_LABEL: Record<HealthAction["kind"], string> = {
  "retry-service": "Retry service",
  "open-plugin-logs": "Open logs",
  "open-app-log": "Open logs",
  "export-diagnostics": "Export diagnostics",
};

const DOT: Record<HealthLevel, string> = {
  ok: "bg-content/20",
  warning: "bg-amber-400",
  error: "bg-red-400",
};

export interface HealthIndicatorProps {
  /** Ante engine state per active session; the webview owns it. */
  engine?: readonly EngineSession[];
  /** Test seams; default to the real host calls. */
  fetchSnapshot?: () => Promise<HealthSnapshot>;
  runAction?: (action: HealthAction) => Promise<void>;
  intervalMs?: number;
  /** Where the popover opens: above (sidebar footer) or below (title bar). */
  side?: "top" | "bottom";
  /** Which edge of the trigger the popover lines up with. */
  align?: "start" | "end";
}

/**
 * A dot that stays quiet while all is well and shows a short label when not.
 * Click opens a list of problems with the action that fixes each. Read-only:
 * it never starts anything on its own.
 */
export function HealthIndicator({
  engine = [],
  fetchSnapshot = fetchHealthSnapshot,
  runAction = runHealthAction,
  intervalMs,
  side = "top",
  align = "end",
}: HealthIndicatorProps) {
  const { snapshot, refresh } = useHealthSnapshot(fetchSnapshot, intervalMs);
  const summary = useMemo(() => summarizeHealth(snapshot, engine), [snapshot, engine]);
  const [open, setOpen] = useState(false);
  const [bundle, setBundle] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  const perform = async (problemId: string, action: HealthAction) => {
    if (action.kind === "export-diagnostics") {
      setOpen(false);
      setBundle(true);
      return;
    }
    const id = `${problemId}:${action.kind}`;
    setBusy(id);
    setFailure(null);
    try {
      await runAction(action);
      if (action.kind === "retry-service") await refresh();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const quiet = summary.level === "ok";
  return (
    <div className="relative inline-flex" data-health-level={summary.level}>
      <button
        ref={trigger}
        type="button"
        data-health-trigger=""
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={quiet ? "System health: all good" : `System health: ${summary.label}`}
        onClick={() => setOpen((value) => !value)}
        className="flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] text-content/60 hover:bg-content/8 focus-visible:outline-2 focus-visible:outline-accent"
      >
        <span aria-hidden className={`size-1.5 rounded-full ${DOT[summary.level]}`} />
        {quiet ? null : <span data-health-label="">{summary.label}</span>}
      </button>
      {open ? (
        <Popover
          anchor={trigger}
          side={side}
          align={align}
          width={320}
          onDismiss={() => setOpen(false)}
          ignore="[data-health-trigger]"
          role="dialog"
          aria-label="System health"
          data-health-popover=""
          className="p-3 text-[12px]"
        >
          {summary.problems.length === 0 ? (
            <p className="text-content/60">Everything is running normally.</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {summary.problems.map(({ logPreview, ...problem }) => (
                <li key={problem.id} data-health-problem={problem.severity}>
                  <div className="flex items-start gap-2">
                    <span
                      aria-hidden
                      className={`mt-1.5 size-1.5 shrink-0 rounded-full ${
                        problem.severity === "error"
                          ? DOT.error
                          : problem.severity === "warning"
                            ? DOT.warning
                            : DOT.ok
                      }`}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-content">{problem.title}</div>
                      {problem.detail ? (
                        <p className="mt-0.5 line-clamp-3 break-words text-content/50">
                          {problem.detail}
                        </p>
                      ) : null}
                      {problem.actions.length > 0 ? (
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {problem.actions.map((action) => (
                            <SecondaryButton
                              key={action.kind}
                              disabled={busy !== null}
                              onClick={() => void perform(problem.id, action)}
                            >
                              {busy === `${problem.id}:${action.kind}`
                                ? "Working…"
                                : ACTION_LABEL[action.kind]}
                            </SecondaryButton>
                          ))}
                          {logPreview ? (
                            <SecondaryButton
                              disabled={busy !== null}
                              onClick={async () => {
                                setBusy("preview");
                                const events = problem.actions.some(a => a.kind === "open-app-log")
                                  ? await fetchLogPreview().catch(() => "") : "";
                                setBusy(null);
                                setOpen(false);
                                setPreview(events ? `${logPreview}\n\n${events}` : logPreview);
                              }}
                            >
                              Copy logs to session
                            </SecondaryButton>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {failure ? (
            <p role="alert" data-health-failure="" className="mt-2 text-red-400">
              {failure}
            </p>
          ) : null}
        </Popover>
      ) : null}
      {bundle ? <SupportBundleDialog onClose={() => setBundle(false)} /> : null}
      {preview ? (
        <Modal title="Copy logs to session" size="sm" fitViewport onClose={() => setPreview(null)}>
          <div className="flex flex-col gap-3 p-4 text-[13px]">
            <p>Review this redacted health summary. Raw logs, names and paths are excluded.</p>
            <pre className="max-h-[40vh] overflow-auto rounded-md bg-content/5 p-3 text-[12px] break-all whitespace-pre-wrap">{preview}</pre>
            <p>This will append to an editable session draft. Nothing is sent.</p>
            <div className="flex justify-end gap-2">
              <SecondaryButton onClick={() => setPreview(null)}>Cancel</SecondaryButton>
              <SecondaryButton
                onClick={() => {
                  setPreview(null);
                  requestAddToChat(preview, "plain");
                }}
              >
                Add to draft
              </SecondaryButton>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}

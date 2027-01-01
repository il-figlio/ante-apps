import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { LAYER } from "../../../shared/lib/layers";
import { isOwnDenial, useSettled } from "../../../shared/lib/oneAnswer";
import { visible } from "../../mobile/model/phoneToolApprovals";
import {
  answerAgentAppConfirmation,
  subscribeAgentAppConfirmations,
  type AgentAppConfirmRequest,
} from "../model/agentAppConfirm";

/**
 * Asks the user before an agent changes something that outlives its session
 * (soul, memory, habits, automations) or reaches another project. Mounted
 * once per window; shows the oldest waiting request. Escape or the scrim
 * declines; no answer before the request expires (CONFIRM_TIMEOUT_MS, under
 * the CLI's deadline) declines on its own. The detail is shown in full, and
 * Allow waits until it was scrolled to its end, and a moment after the request
 * appears: a double click on the one before is no answer to this one.
 * Everything an agent, a file or a title can have written is escaped here, so no caller has to.
 */
export function AgentAppConfirmDialog() {
  const [queue, setQueue] = useState<readonly AgentAppConfirmRequest[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const denyRef = useRef<HTMLButtonElement>(null);
  /** The request whose detail was seen to its end. */
  const [readTo, setReadTo] = useState<string>();
  const detailRef = useRef<HTMLPreElement>(null);
  /** All of it but the buttons: in a low window this scrolls, so that they stay in view. */
  const bodyRef = useRef<HTMLDivElement>(null);
  const current = queue[0];
  const settled = useSettled(current?.id);

  useEffect(() => subscribeAgentAppConfirmations(setQueue), []);

  useEffect(() => {
    if (!current) return;
    denyRef.current?.focus();
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [current?.id]);

  const read = () => {
    const atEnd = (box: HTMLElement | null) => !box || box.scrollTop + box.clientHeight >= box.scrollHeight - 2;
    if (current && atEnd(detailRef.current) && atEnd(bodyRef.current)) setReadTo(current.id);
  };
  // At every tick: a wider window may show all of it, and then there is nothing to scroll.
  useEffect(read);

  useEffect(() => {
    if (!current) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" && !(event.repeat && event.key === "Enter")) return;
      event.preventDefault();
      event.stopPropagation();
      // A key held down since the request before is no answer to this one.
      if (event.repeat) return;
      answerAgentAppConfirmation(current.id, false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [current?.id]);

  if (!current) return null;
  const seconds = Math.max(0, Math.ceil((current.expiresAt - now) / 1000));
  const more = queue.length - 1;
  const detail = current.detail ? visible(current.detail) : undefined;

  return createPortal(
    <div className="fixed inset-0" style={{ zIndex: LAYER.dialog }}>
      <div
        className="dialog-scrim absolute inset-0 z-0 bg-black/30"
        onMouseDown={(event) => isOwnDenial(event) && answerAgentAppConfirmation(current.id, false)}
      />
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label="Allow this agent action?"
        data-testid="agent-app-confirm"
        onMouseDown={(event) => event.stopPropagation()}
        className="modal-surface absolute z-[1] left-1/2 top-[min(22%,96px)] flex max-h-[calc(100%-min(22%,96px)-12px)] w-[min(460px,calc(100vw-24px))] -translate-x-1/2 flex-col gap-3 rounded-lg border border-content/10 bg-background-base dark:bg-content/5 p-4 shadow-xl backdrop-blur-xl"
      >
        <div
          key={current.id}
          ref={bodyRef}
          onScroll={read}
          data-testid="agent-app-confirm-body"
          className="flex min-h-0 flex-col gap-1 overflow-y-auto [&>*]:shrink-0"
        >
          <h2 className="text-[13px] font-medium leading-tight text-content">
            Allow this agent action?
          </h2>
          <p className="text-[12px] leading-snug text-content/55">
            {current.sessionTitle ? `“${visible(current.sessionTitle)}”` : "An agent session"} wants to run{" "}
            <span className="font-mono text-content/75">{visible(current.action)}</span>:
          </p>
          <p className="text-[12px] leading-snug text-content">{visible(current.summary)}</p>
          {detail ? (
            <p className="text-[11px] leading-tight text-content/40">
              Full text below ({detail.length.toLocaleString()} characters
              {detail.includes("\n")
                ? `, ${detail.split("\n").length.toLocaleString()} lines`
                : ""}
              ):
            </p>
          ) : null}
          {detail ? (
            <pre
              ref={detailRef}
              onScroll={read}
              data-testid="agent-app-confirm-detail"
              tabIndex={0}
              className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border border-content/10 bg-content/5 px-2 py-1.5 font-mono text-[11px] leading-snug text-content/70">
              {detail}
            </pre>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-col gap-1">
          {readTo === current.id ? null : (
            <p className="text-[11px] leading-tight text-content/70">Scroll the text to its end to allow this.</p>
          )}
          <p className="text-[11px] leading-tight text-content/40">
            Declined automatically in {seconds}s.
            {more > 0 ? ` ${more} more waiting.` : ""}
          </p>
        </div>
        <div className="flex shrink-0 justify-end gap-2">
          <button
            ref={denyRef}
            type="button"
            onClick={(event) => isOwnDenial(event) && answerAgentAppConfirmation(current.id, false)}
            className="rounded-md px-3 py-1.5 text-[12px] text-content/70 hover:bg-content/8 hover:text-content"
          >
            Deny
          </button>
          <button
            type="button"
            disabled={!settled || readTo !== current.id}
            onClick={() => answerAgentAppConfirmation(current.id, true)}
            className="rounded-md bg-content px-3 py-1.5 text-[12px] font-medium text-background-base hover:opacity-90 disabled:opacity-50"
          >
            Allow
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

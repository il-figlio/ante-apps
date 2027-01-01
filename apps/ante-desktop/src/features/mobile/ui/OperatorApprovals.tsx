import { isOwnAnswer, isOwnDenial } from "../../../shared/lib/oneAnswer";
import { OPEN_SESSION_LINK_EVENT } from "../../preview/model/openLink";
import { useCallback, useEffect, useState } from "react";
import {
  confirmApprovalRun,
  listApprovals,
  onApprovalsChanged,
  resolveApproval,
  type Approval,
} from "../model/operatorLink";

const button =
  "rounded-lg bg-selection px-2.5 py-1.5 text-[12px] font-medium hover:bg-selection-hover disabled:opacity-40";
const quiet =
  "px-2.5 py-1.5 text-[12px] text-content/50 hover:text-content disabled:opacity-40";

/**
 * A tool request this list cannot show whole. Approving it here would answer the agent at once, so
 * it is only allowed in its conversation, where all of it can be read. (An app action that is too
 * large asks again, in full, before it runs.)
 */
const readInConversation = (item: Approval) =>
  item.workflow === "tool" && (!item.content || !!item.content.reviewOnDesktop);

/**
 * Pending approvals from the chief Ante (operator link). The desktop can
 * decide all of them; the ones the phone may not decide are marked.
 * Renders nothing without `VITE_PHONE_PAIRING=1`.
 */
export function OperatorApprovals() {
  if (import.meta.env.VITE_PHONE_PAIRING !== "1") return null;
  return <PendingApprovals />;
}

function PendingApprovals() {
  const [items, setItems] = useState<Approval[]>([]);
  const [waiting, setWaiting] = useState<Approval[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const refresh = useCallback(async () => {
    try {
      setItems(await listApprovals("pending"));
      setWaiting(await listApprovals("confirm"));
    } catch (reason) {
      setError(String(reason));
    }
  }, []);
  useEffect(() => {
    void refresh();
    // The phone can decide too, and approvals expire: refresh on change and slowly.
    const off = onApprovalsChanged(() => void refresh());
    const timer = setInterval(() => void refresh(), 10_000);
    return () => {
      off();
      clearInterval(timer);
    };
  }, [refresh]);
  const decide = async (id: string, decision: "approve" | "deny") => {
    setBusy(id);
    setError("");
    try {
      await resolveApproval(id, decision, "desktop");
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy("");
      void refresh();
    }
  };
  const runNow = async (id: string) => {
    setBusy(id);
    setError("");
    try {
      await confirmApprovalRun(id);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy("");
      void refresh();
    }
  };
  return (
    <section aria-label="Approvals" className="flex flex-col gap-2">
      <h3 className="text-[13px] font-medium text-content/80">Approvals</h3>
      {waiting.length > 0 ? (
        <div className="flex flex-col gap-2" aria-label="Approved while Ante Desktop was closed">
          <p className="text-[12px] text-content/60">
            Approved while Ante Desktop was closed. These do not run on their own: check what each one does, then run it.
          </p>
          <ul className="flex flex-col gap-2">
            {waiting.map((item) => (
              <li
                key={item.id}
                className="flex items-center justify-between gap-3 rounded-lg border border-content/10 px-3 py-2"
              >
                <div className="min-w-0 text-[13px]">
                  <p className="break-words">{item.summary}</p>
                  {item.content?.rows.map((row, index) => (
                    <p key={`${row.label}-${index}`} className="mt-0.5 whitespace-pre-wrap break-words text-[12px]">
                      <span className="text-content/45">{row.label} </span>
                      {row.text}
                    </p>
                  ))}
                  <p className="mt-1 text-[11px] text-content/45">
                    {item.action} from {item.origin}, approved by {item.decidedBy ?? "the owner"}
                  </p>
                </div>
                <button className={button} disabled={busy === item.id} onClick={(event) => isOwnAnswer(event) && void runNow(item.id)}>
                  Run now
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {items.length === 0 ? (
        <p className="text-[12px] text-content/45">Nothing is waiting for you.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {items.map((item) => (
            <li
              key={item.id}
              className="flex items-center justify-between gap-3 rounded-lg border border-content/10 px-3 py-2"
            >
              <div className="min-w-0 text-[13px]">
                <p className="break-words">{item.summary}</p>
                {item.content ? (
                  <dl className="mt-1 flex flex-col gap-0.5 text-[12px]">
                    {item.content.rows.map((row, index) => (
                      <div key={`${row.label}-${index}`} className="flex gap-2">
                        <dt className="shrink-0 text-content/45">{row.label}</dt>
                        <dd className="min-w-0 whitespace-pre-wrap break-words">
                          {row.text}
                        </dd>
                      </div>
                    ))}
                  </dl>
                ) : null}
                {item.content?.reviewOnDesktop || readInConversation(item) ? (
                  <p className="mt-1 text-[12px] text-amber-500">
                    {readInConversation(item)
                      ? "This is not the whole request. Open the conversation to read it and decide."
                      : "Too large to show here: approving opens the full review on this desktop."}
                  </p>
                ) : null}
                <p className="mt-1 text-[11px] text-content/45">
                  {item.action} from {item.origin}
                  {item.phoneMayDecide ? "" : ", desktop only"}
                </p>
              </div>
              <div className="flex shrink-0 gap-1">
                {readInConversation(item) ? (
                  <button
                    className={button}
                    disabled={!item.binding}
                    onClick={() =>
                      window.dispatchEvent(
                        new CustomEvent(OPEN_SESSION_LINK_EVENT, { detail: item.binding?.sessionId }),
                      )
                    }
                  >
                    Open conversation
                  </button>
                ) : (
                  <button
                    className={button}
                    disabled={busy === item.id}
                    onClick={(event) => isOwnAnswer(event) && void decide(item.id, "approve")}
                  >
                    Approve
                  </button>
                )}
                <button
                  className={quiet}
                  disabled={busy === item.id}
                  onClick={(event) => isOwnDenial(event) && void decide(item.id, "deny")}
                >
                  Deny
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="break-words text-[12px] text-red-400">
          {error}
        </p>
      )}
    </section>
  );
}

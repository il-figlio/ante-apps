import { useLayoutEffect, useRef, useState } from "react";
import { visible } from "../../mobile/model/phoneToolApprovals";
import { approvalRequestText } from "../model/approvalRequest";
import type { ApprovalToolRequest } from "../model/session";

/** The box is 12 rows high. A guess at 48 characters a row, for before it can be measured. */
const runsPastBox = (text: string) =>
  text.split("\n").reduce((rows, line) => rows + Math.max(1, Math.ceil(line.length / 48)), 0) > 12;

/** The whole call an approval would allow, shown next to its buttons. */
export function ApprovalRequest({
  request,
  card = false,
  className = "",
}: {
  request: ApprovalToolRequest | undefined;
  /** On a small card, where `approvalFitsCard` already bounds it: nothing may be scrolled out of view. */
  card?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const box = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || card) return;
    const measure = () => setOverflows(element.scrollHeight > element.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const watching = new ResizeObserver(measure);
    watching.observe(element);
    return () => watching.disconnect();
  }, [request, card, open]);
  if (!request)
    return (
      <p className={`text-[12px] leading-5 text-amber-600 dark:text-amber-400 ${className}`}>
        The agent did not state this request in full, so what it would run is not shown here.
      </p>
    );
  const text = approvalRequestText(request, card);
  const boxed = !card && !open;
  return (
    <div data-approval-request className={`min-w-0 text-[12px] leading-5 ${className}`}>
      <span className="font-medium text-content/80">{visible(request.tool) || "Unnamed tool"}</span>
      {text ? (
        <pre
          ref={box}
          tabIndex={0}
          aria-label="Full request"
          className={`min-w-0 whitespace-pre-wrap break-all font-mono text-content/70 ${boxed ? "approval-scroll max-h-60 overflow-auto" : ""}`}
        >
          {text}
        </pre>
      ) : null}
      {boxed && text && (overflows || runsPastBox(text)) ? (
        <p className="mt-1 text-amber-600 dark:text-amber-400">
          Long request. Read to the end before allowing it.{" "}
          <button type="button" className="underline" onClick={() => setOpen(true)}>
            Show all
          </button>
        </p>
      ) : null}
    </div>
  );
}

import { useEffect } from "react";
import { Sparkles } from "../../../shared/ui/icons";
import {
  requestAskAnte,
  setWorkspaceFocus,
  type WorkspaceFocus,
} from "../model/workspaceAgent";

/**
 * "Ask Ante" for a view's header: opens the workspace agent, and while the
 * view is mounted tells it what the user has selected, so "this note" and
 * "this folder" mean something.
 */
export function AskAnteButton({
  focus,
  className,
}: {
  focus?: WorkspaceFocus;
  className?: string;
}) {
  const { kind, id, title, folder } = focus ?? {};
  useEffect(() => {
    setWorkspaceFocus(focus && { kind: focus.kind, id, title, folder });
    return () => setWorkspaceFocus(undefined);
    // Re-report only when the selection itself changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, id, title, folder]);
  return (
    <button
      type="button"
      title="Ask Ante about this"
      aria-label="Ask Ante"
      onClick={() => requestAskAnte(focus)}
      className={
        className ??
        "grid size-6 shrink-0 place-items-center rounded-md text-content/45 hover:bg-content/10 hover:text-content"
      }
    >
      <Sparkles className="size-3.5" strokeWidth={1.75} />
    </button>
  );
}

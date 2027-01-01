import { useSyncExternalStore } from "react";
import { onRefusedChange, refusedChat, type RefusedChat } from "../model/refusedChats";

export function useRefusedChat(sessionId: string): RefusedChat | undefined {
  return useSyncExternalStore(onRefusedChange, () => refusedChat(sessionId));
}

/** By a chat that another window saved or deleted while it was open here: where its messages go, and what to do. */
export function RefusedChatNotice({ chat, busy, onOpen }: { chat: RefusedChat; busy: boolean; onOpen?: (id: string) => void }) {
  const copy = chat.copyTitle;
  return (
    <div role="status" data-testid="refused-chat" className="mb-2 flex items-center gap-3 rounded-lg border border-content/10 bg-content/5 px-3 py-2 text-[12px] leading-snug text-content/70">
      <p className="min-w-0 flex-1 break-words">
        This chat was opened, changed or deleted in another window.{" "}
        {copy ? `What is new here is saved in “${copy}”. ` : ""}
        {busy
          ? "Once this turn ends, nothing more can be sent from here."
          : copy
            ? "Go on in the copy, which takes along what you have typed, or reload this window to go on in the saved chat."
            : "Reload this window to go on in the saved chat. Copy what you have typed first."}
      </p>
      {copy && !busy && onOpen ? (
        <button
          type="button"
          className="shrink-0 rounded-md bg-content/10 px-2.5 py-1.5 font-medium text-content hover:bg-content/15"
          onClick={() => onOpen(chat.copyId)}
        >
          Open the copy
        </button>
      ) : null}
    </div>
  );
}

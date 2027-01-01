import { useEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { LAYER } from "../../../shared/lib/layers";
import { storageFailing, subscribeStorageFailing } from "../../../shared/lib/storedChange";
import { copyTitle } from "../model/refusedChats";
import { dismissCopy, onSaveFailureChange, retryFailedSaves, savedCopy, saveFailure } from "../model/saveHealth";

/**
 * One notice while chats cannot be saved, which leaves by itself once they are, of a chat that was saved as a copy, or
 * while settings cannot be saved.
 */
export function SaveFailureNotice({ onOpen }: { onOpen?: (id: string) => void } = {}) {
  const copy = useSyncExternalStore(onSaveFailureChange, savedCopy);
  const error = useSyncExternalStore(onSaveFailureChange, saveFailure);
  const [hidden, setHidden] = useState(false);
  const failing = error !== null;
  // Hiding lasts until saving works again; the next failure shows anew.
  useEffect(() => {
    if (!failing) setHidden(false);
  }, [failing]);
  const said = failing && !hidden;
  const unsaved = useSyncExternalStore(subscribeStorageFailing, storageFailing);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (!unsaved) setSeen(false);
  }, [unsaved]);
  if (!said && !copy) return unsaved && !seen ? <SettingsNotSaved onHide={() => setSeen(true)} /> : null;
  return createPortal(
    <section
      role="alert"
      aria-label={said ? "Chats are not being saved" : "A chat was saved as a copy"}
      style={{ zIndex: LAYER.toast }}
      className="fixed bottom-3 left-3 w-[min(340px,calc(100vw-24px))] rounded-xl border border-content/10 bg-background-base px-3 py-3 text-content shadow-xl"
    >
      <p className="text-[13px] font-semibold">{said ? "Chats are not being saved" : "A chat was saved as a copy"}</p>
      <p className="mt-1 break-words text-[12px] leading-relaxed text-content/60">
        {said
          ? `Recent changes are only in memory. Ante Desktop keeps trying. (${error})`
          : `“${copy!.title || "Untitled"}” was opened, changed or deleted in another window. What this window had of it is in “${copyTitle(copy!.title)}”.`}
      </p>
      <div className="mt-3 flex justify-end gap-2">
        <button
          type="button"
          className="rounded-md px-2.5 py-1.5 text-[12px] text-content/60 hover:bg-content/10 hover:text-content"
          onClick={() => (said ? setHidden(true) : dismissCopy())}
        >
          Hide
        </button>
        {said || onOpen ? (
          <button
            type="button"
            className="rounded-md bg-content/10 px-2.5 py-1.5 text-[12px] font-medium hover:bg-content/15"
            onClick={() => {
              if (said) return retryFailedSaves();
              onOpen!(copy!.copyId);
              dismissCopy();
            }}
          >
            {said ? "Try again" : "Open the copy"}
          </button>
        ) : null}
      </div>
    </section>,
    document.body,
  );
}

function SettingsNotSaved({ onHide }: { onHide: () => void }) {
  return createPortal(
    <section
      role="alert"
      aria-label="A change was not saved"
      style={{ zIndex: LAYER.toast }}
      className="fixed bottom-3 left-3 w-[min(340px,calc(100vw-24px))] rounded-xl border border-content/10 bg-background-base px-3 py-3 text-content shadow-xl"
    >
      <p className="text-[13px] font-semibold">A change was not saved</p>
      <p className="mt-1 text-[12px] leading-relaxed text-content/60">
        The storage for settings and lists is full or not available. Your last change to one of them may be gone after a restart. Chats
        and notes are not affected.
      </p>
      <div className="mt-3 flex justify-end">
        <button
          type="button"
          className="rounded-md px-2.5 py-1.5 text-[12px] text-content/60 hover:bg-content/10 hover:text-content"
          onClick={onHide}
        >
          Hide
        </button>
      </div>
    </section>,
    document.body,
  );
}

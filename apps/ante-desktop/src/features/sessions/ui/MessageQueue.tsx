import { askFirst } from "../../../platform/tauri/askFirst";
import { useEffect, useRef, useState } from "react";
import {
  Check,
  CornerDownRight,
  ListEnd,
  Pause,
  Pencil,
  Play,
  Trash2,
  X,
} from "../../../shared/ui/icons";
import { keepDraft, keptDraft } from "../../../shared/lib/keptDraft";
import { registerPendingSave } from "../../../shared/lib/pendingSaves";
import { isImeComposition } from "../../../shared/lib/keyboard";
import { unavailableGroupDraft } from "../../parallel/model/groupRuns";
import type { QueuedMessageAction } from "../model/messageQueue";
import type {
  MessageQueueStatus,
  QueuePauseReason,
  QueuedMessage,
} from "../model/session";

/** The headline for a paused queue; says who paused it. */
export function queuePausedLabel(
  reason: QueuePauseReason | undefined,
  variant: "queue" | "messages" = "queue",
): string {
  if (variant === "messages") return "Messages paused";
  if (reason === "interrupted") return "Queue paused because you interrupted";
  if (reason === "harness")
    return "Queue paused: Ante restarted mid-turn";
  if (reason === "editing")
    return "Queue paused: check the message you were editing";
  if (reason === "error") return "Queue paused because the last turn failed";
  return "Queue paused";
}

export function MessageQueue({
  owner,
  messages,
  status,
  pauseReason,
  onDelete,
  onEdit,
  onEditingChange,
  onSteer,
  actionFor,
  onResume,
  variant = "queue",
  sendingId,
}: {
  /** The chat. Only one that can be edited in needs it. */
  owner?: string;
  messages: QueuedMessage[];
  status?: MessageQueueStatus;
  pauseReason?: QueuePauseReason;
  onDelete?: (messageId: string) => void;
  /** `unfinished`: the pane goes, and the person did not save it. */
  onEdit?: (messageId: string, text: string, unfinished?: true) => boolean | void;
  /** `text`: what is in the field, given when the window is saved. */
  onEditingChange?: (messageId?: string, text?: string) => void;
  onSteer?: (messageId: string) => void;
  actionFor?: (message: QueuedMessage) => QueuedMessageAction | undefined;
  onResume?: () => void;
  variant?: "queue" | "messages";
  sendingId?: string;
}) {
  const [editingId, setEditingId] = useState<string>();
  const [editDraft, setEditDraft] = useState("");
  const onEditingChangeRef = useRef(onEditingChange);
  onEditingChangeRef.current = onEditingChange;
  const editingIdRef = useRef(editingId);
  editingIdRef.current = editingId;
  const saveOpenRef = useRef<() => void>(() => {});
  saveOpenRef.current = () => {
    const open = messages.find((entry) => entry.id === editingId);
    if (!open || editDraft === open.text) return;
    // The chat itself is closed: the edit is opened again with it.
    if (onEdit?.(open.id, editDraft, true) === false) keepDraft(`queue-edit:${owner ?? ""}:${open.id}`, editDraft);
  };
  /** What is in the field, when that is neither the message nor what the window was last saved with. */
  const unstored = useRef<() => { id: string; text: string } | undefined>(() => undefined);
  unstored.current = () => {
    const open = messages.find((entry) => entry.id === editingId);
    return open && editDraft !== (open.openEdit ?? open.text) ? { id: open.id, text: editDraft } : undefined;
  };
  // Quit and Reload do not close the pane first. The message stays as it was, so Cancel still works when nobody quits.
  useEffect(
    () =>
      editingId && onEditingChangeRef.current
        ? registerPendingSave({
            // At once: the chats are saved right after this is called.
            flush: async () => {
              const edit = unstored.current();
              if (edit) onEditingChangeRef.current?.(edit.id, edit.text);
            },
            unsaved: () => {
              const edit = unstored.current();
              return edit ? [{ what: "a waiting message", text: `queue-edit ${edit.id} ${edit.text}` }] : [];
            },
          })
        : undefined,
    [editingId],
  );
  useEffect(() => {
    return () => {
      if (!editingIdRef.current) return;
      // The pane is closed over an open edit. Neither the old text nor half of the new one may go out by itself.
      saveOpenRef.current();
      onEditingChangeRef.current?.();
    };
  }, []);
  useEffect(() => {
    if (editingIdRef.current || !onEdit) return;
    const left = messages.find((message) => keptDraft(`queue-edit:${owner ?? ""}:${message.id}`) !== undefined);
    if (!left) return;
    setEditingId(left.id);
    setEditDraft(keptDraft<string>(`queue-edit:${owner ?? ""}:${left.id}`) ?? left.text);
    keepDraft(`queue-edit:${owner ?? ""}:${left.id}`, undefined);
    onEditingChangeRef.current?.(left.id);
  }, [owner, messages, onEdit]);
  if (messages.length === 0) return null;
  const paused = status === "paused";
  const hasAvailable = messages.some(message => !unavailableGroupDraft(message));
  const failed = messages.some((message) => message.error && !unavailableGroupDraft(message));
  const actions = messages.map(message =>
    onSteer && !message.anteSessionCompletion ? actionFor?.(message) : undefined,
  );

  const startEdit = (message: QueuedMessage) => {
    const open = messages.find((entry) => entry.id === editingId);
    // Another one is being edited: its changes are saved first, and it stays open when they cannot be.
    if (open && editDraft !== open.text) {
      if (!editDraft.trim() && open.attachments.length === 0) return;
      if (onEdit?.(open.id, editDraft) === false) return;
    }
    setEditingId(message.id);
    setEditDraft(message.text);
    onEditingChange?.(message.id);
  };
  const cancelEdit = () => {
    setEditingId(undefined);
    setEditDraft("");
    onEditingChange?.();
  };
  const saveEdit = (message: QueuedMessage) => {
    if (!editDraft.trim() && message.attachments.length === 0) return;
    // Refused, the text stays here.
    if (onEdit?.(message.id, editDraft) === false) return;
    setEditingId(undefined);
    setEditDraft("");
  };

  return (
    <div className="px-2 text-content/55" data-message-queue>
      <div
        className="relative z-0 rounded-t-[10px] border border-b-0 border-content/10 bg-content/3 px-2.5 py-0.5"
        data-message-queue-card
      >
        {paused && hasAvailable ? (
          <div className="flex h-7 items-center gap-2 border-b border-stroke text-[12px]">
            <Pause className="size-3.5" />
            <span className="min-w-0 flex-1 truncate">
              {failed
                ? "A message couldn't be sent"
                : queuePausedLabel(messages.some((message) => message.unfinished) ? "editing" : pauseReason, variant)}
            </span>
            <button
              type="button"
              onClick={onResume}
              className="flex h-6 shrink-0 items-center gap-1.5 rounded-md px-1.5 hover:bg-content/10 hover:text-content"
            >
              <Play className="size-3.5" />
              {failed ? "Retry" : "Resume"}
            </button>
          </div>
        ) : null}
        {variant === "queue" && !paused && actions.includes("wait") ? (
          <div role="status" className="py-1 text-[11px] text-content/65">
            Queued for the next turn
          </div>
        ) : null}
        {variant === "messages" && !paused && hasAvailable ? (
          <div role="status" className="py-1 text-[11px] text-content/50">
            {sendingId ? "Sending…" : "Waiting to send"}
          </div>
        ) : null}
        {messages.map((message, index) => {
          const action = actions[index];
          const sending = sendingId === message.id;
          const editing = editingId === message.id;
          const label =
            (message.anteSessionCompletion
              ? message.anteSessionCompletion.sessionCount
                ? `${message.anteSessionCompletion.sessionCount} sessions finished`
                : `Session ${message.anteSessionCompletion.status}: ${message.anteSessionCompletion.title}`
              : message.text.trim()) ||
            message.noteCard?.title ||
            message.handoffCard?.brief ||
            `${message.attachments.length} attachment${message.attachments.length === 1 ? "" : "s"}`;
          return (
            <div
              key={message.id}
              className={`flex min-h-8 items-center gap-2.5 text-[12px] ${
                index > 0 ? "border-t border-content/5" : ""
              }`}
            >
              <ListEnd className="size-3.5 shrink-0 text-content/35" />
              {editing ? (
                <>
                  <textarea
                    autoFocus
                    aria-label="Edit queued message"
                    value={editDraft}
                    rows={1}
                    onChange={(event) => setEditDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (isImeComposition(event.nativeEvent)) return;
                      if (event.key === "Escape") {
                        event.preventDefault();
                        cancelEdit();
                      } else if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault();
                        saveEdit(message);
                      }
                    }}
                    className="min-h-6 min-w-0 flex-1 resize-none rounded-md border border-content/15 bg-content/5 px-1.5 py-0.5 text-[12px] text-content outline-none focus:border-content/30"
                  />
                  <button
                    type="button"
                    title="Save queued message"
                    aria-label="Save queued message"
                    disabled={
                      !editDraft.trim() && message.attachments.length === 0
                    }
                    onClick={() => saveEdit(message)}
                    className="grid size-6 shrink-0 place-items-center rounded-md hover:bg-content/10 hover:text-content disabled:opacity-30"
                  >
                    <Check className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    title="Cancel queued message edit"
                    aria-label="Cancel queued message edit"
                    onClick={cancelEdit}
                    className="grid size-6 shrink-0 place-items-center rounded-md hover:bg-content/10 hover:text-content"
                  >
                    <X className="size-3.5" />
                  </button>
                </>
              ) : (
                <>
                  <div className="min-w-0 flex-1 py-1">
                    <div className="truncate text-content/75" title={label}>
                      {label}
                    </div>
                    {unavailableGroupDraft(message) ? (
                      <p role="status" className="text-content/65">
                        Saved here. This build can’t send group runs.
                      </p>
                    ) : message.error ? (
                      <p role="alert" className="text-red-400">
                        {message.error}
                      </p>
                    ) : null}
                  </div>
                  {action === "steer" || action === "send" ? (
                    <button
                      type="button"
                      title={action === "steer" ? "Send this message into the current turn" : "Start a new turn with this message"}
                      disabled={sending}
                      onClick={() => onSteer?.(message.id)}
                      className="flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-content/50 transition-colors hover:bg-content/8 hover:text-content/90 disabled:opacity-40"
                    >
                      <CornerDownRight className="size-3.5" />
                      {action === "steer" ? "Steer" : "Send now"}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    title="Edit queued message"
                    aria-label="Edit queued message"
                    disabled={sending || !!message.anteSessionCompletion}
                    onClick={() => startEdit(message)}
                    className="grid size-6 shrink-0 place-items-center rounded-md text-content/40 transition-colors hover:bg-content/8 hover:text-content/90 disabled:opacity-40"
                  >
                    <Pencil className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    title="Remove queued message"
                    aria-label="Remove queued message"
                    disabled={sending}
                    onClick={() => {
                      // The app's own report was not written by anyone.
                      if (message.anteSessionCompletion) return onDelete?.(message.id);
                      void askFirst("Remove this message? It was not sent yet. This can’t be undone.", "Remove").then((yes) => {
                        if (yes) onDelete?.(message.id);
                      });
                    }}
                    className="grid size-6 shrink-0 place-items-center rounded-md text-content/40 transition-colors hover:bg-content/8 hover:text-content/90 disabled:opacity-40"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

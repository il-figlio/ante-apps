import { useState } from "react";
import { prettyCwd } from "../../../shared/lib/paths";
import { Modal } from "../../../shared/ui/Modal";
import { IGNORED_FILES_GO, shortList } from "../../source-control/model/worktrees";

export type SessionDeleteChoice = {
  confirmed: boolean;
  deleteWorktree: boolean;
};

export function DeleteSessionDialog({
  title,
  also = "",
  unusedWorktree,
  lost = [],
  onClose,
}: {
  title: string;
  /** What stops or is lost with it. */
  also?: string;
  unusedWorktree: string;
  /** Ignored files and submodules in it. */
  lost?: readonly string[];
  onClose: (choice: SessionDeleteChoice) => void;
}) {
  const [deleteWorktree, setDeleteWorktree] = useState(false);
  return (
    <Modal
      title="Delete session?"
      size="sm"
      onClose={() => onClose({ confirmed: false, deleteWorktree: false })}
    >
      <div className="flex flex-col gap-4 p-4 text-[12px]">
        <p>“{title}” will be permanently deleted. {also}</p>
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            checked={deleteWorktree}
            onChange={(e) => setDeleteWorktree(e.target.checked)}
            className="mt-0.5 accent-accent"
          />
          <span>
            Also delete the unused worktree
            <span className="mt-1 block break-all text-[11px] text-content/45">
              {prettyCwd(unusedWorktree)}
            </span>
            <span className="mt-1 block text-[11px] text-content/45">
              The branch is kept. If files have uncommitted changes, the
              worktree stays. {IGNORED_FILES_GO}
            </span>
            {lost.length ? (
              <span className="mt-1 block break-all text-[11px] text-amber-400">
                Deleted too: {shortList(lost)}
              </span>
            ) : null}
          </span>
        </label>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={() => onClose({ confirmed: false, deleteWorktree: false })}
            className="rounded-md px-3 py-1.5 hover:bg-content/8 active:scale-[0.97]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => onClose({ confirmed: true, deleteWorktree })}
            className="rounded-md bg-red-500/20 px-3 py-1.5 font-medium text-red-400 hover:bg-red-500/30 active:scale-[0.97]"
          >
            Delete session
          </button>
        </div>
      </div>
    </Modal>
  );
}

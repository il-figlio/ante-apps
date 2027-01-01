import { ChevronDown, ChevronRight, FileDiff } from "../../../shared/ui/icons";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  keepSessionChanges,
  undoSessionChanges,
  type CheckpointFile,
} from "../model/checkpoint";
import {
  EMPTY_SESSION_REVIEW,
  sessionReviewCache,
} from "../model/sessionReviewCache";
import { invalidateProjectFiles } from "../../files/model/fileIndex";
import { invalidateWatchedFiles } from "../../files/model/fileWatch";
import { basename, notifyGitChanged } from "../../../platform/tauri/fs";
import { formatInteger } from "../../../shared/lib/numbers";
import { Modal } from "../../../shared/ui/Modal";
import { FileTypeIcon } from "../../files/ui/FileTypeIcon";

type Props = {
  sessionId: string;
  cwd: string;
  enabled?: boolean;
  busy?: boolean;
  undoLocked?: boolean;
  editedPaths?: readonly string[];
  onOpenDiff: (
    path?: string,
    session?: { sessionId: string; cwd: string },
  ) => void;
  onCommit?: (session: { sessionId: string; cwd: string }) => void;
};

export function SessionReview({
  sessionId,
  cwd,
  enabled = true,
  busy = false,
  undoLocked = false,
  editedPaths,
  onOpenDiff,
  onCommit,
}: Props) {
  const { files, setFiles, error, load, filesRef } = useSessionReviewFiles(
    sessionId,
    cwd,
    enabled,
    busy,
    editedPaths,
  );
  const [expanded, setExpanded] = useState(false);
  const [acting, setActing] = useState<"keep" | "undo" | null>(null);
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [trashed, setTrashed] = useState<string[]>([]);
  useEffect(() => setTrashed([]), [sessionId, cwd, busy]);

  useEffect(() => {
    if (files.length <= 3) setExpanded(false);
  }, [files.length]);

  // The card represents the result of a turn. Keep it out of the live turn,
  // then refresh and reveal it once the turn has settled.
  if (busy) return null;
  if (error) {
    return (
      <div className="px-4 pt-1 pb-2 font-sans" data-session-review-shell>
        <div
          role="status"
          className="rounded-xl border border-content/6 bg-content/3 px-3 py-2.5"
        >
          <p className="text-[12px] font-medium text-content/80">
            Couldn’t record changes
          </p>
          <p className="mt-1 text-[11px] text-content/50">{error}</p>
        </div>
      </div>
    );
  }
  // Also shown when Undo left no file for the card.
  const trashNote = trashed.length ? (
    <p role="status" className="px-3 py-2 text-[11px] break-words text-content/60">
      {trashed.join(", ")} {trashed.length === 1 ? "is" : "are"} in the Trash.
      Git may not have all of {trashed.length === 1 ? "it" : "them"},
      such as the results in a notebook.
    </p>
  ) : null;
  if (files.length === 0) {
    return trashNote ? (
      <div className="px-4 pt-1 pb-2 font-sans" data-session-review-shell>
        <div className="rounded-xl border border-content/6 bg-content/3">{trashNote}</div>
      </div>
    ) : null;
  }

  const older = files.find((file) => file.why);
  const disabled = acting != null;
  // Undo leaves those that may be older, and the question names them.
  const canUndoAll =
    !undoLocked && files.some((file) => !file.why) && files.every((file) => file.undoable || file.why);
  const visibleFiles = expanded ? files : files.slice(0, 3);
  const hiddenFileCount = files.length - visibleFiles.length;
  const totals = sumChanges(files);

  const run = (action: "keep" | "undo") => {
    if (disabled) return;
    setActing(action);
    setProblem(null);
    setTrashed([]);
    const op =
      action === "keep"
        ? keepSessionChanges(sessionId, cwd)
        : undoSessionChanges(sessionId, cwd);
    const previous = filesRef.current.map((file) => file.path);
    void op
      .then((status) => {
        notifyGitChanged();
        setFiles(status.files);
        setTrashed(status.trashed ?? []);
        invalidateWatchedFiles(previous);
        invalidateProjectFiles(cwd);
      })
      .catch((reason: unknown) => {
        // Some of the files may have been undone.
        setProblem(reason instanceof Error ? reason.message : String(reason));
        notifyGitChanged();
        invalidateWatchedFiles(previous);
        invalidateProjectFiles(cwd);
        load();
      })
      .finally(() => setActing(null));
  };

  return (
    <div className="px-4 pt-1 pb-2 font-sans" data-session-review-shell>
      <div
        className="overflow-hidden rounded-xl border border-content/6 bg-content/3"
        data-session-review
      >
        <div className="flex min-w-0 items-center gap-2.5 px-3 py-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-content/8 text-content/55">
            <FileDiff className="size-4" strokeWidth={1.75} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[12px] font-medium text-content/80">
              <span title="Workspace changes recorded during the latest turn">
                Changed {files.length} {files.length === 1 ? "file" : "files"}
              </span>
            </div>
            <div className="flex items-center gap-1.5 font-sans text-[11px] font-semibold tabular-nums -mt-0.5">
              <span className="text-diff-add-fg">
                +{formatInteger(totals.additions)}
              </span>
              <span className="text-diff-del-fg">
                -{formatInteger(totals.deletions)}
              </span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              title={
                canUndoAll
                  ? "Undo the recorded changes"
                  : undoLocked
                    ? "Undo is unavailable while another session is running in this project"
                    : older
                      ? `${older.relative}: ${older.why}`
                    : "Undo is unavailable because the workspace was shared, the branch moved, or a recorded file changed afterward"
              }
              disabled={disabled || !canUndoAll}
              onClick={() => setAsking(true)}
              className="h-7 rounded-md px-2.5 text-[11px] text-content/50 hover:bg-content/8 hover:text-content disabled:opacity-35"
            >
              Undo
            </button>
            <button
              type="button"
              title="Keep the recorded changes and dismiss this card"
              disabled={disabled}
              onClick={() => run("keep")}
              className="h-7 rounded-md px-2.5 text-[11px] text-content/50 hover:bg-content/8 hover:text-content disabled:opacity-35"
            >
              Keep
            </button>
            {onCommit ? (
              <button
                type="button"
                title="Commit these changes"
                onClick={() => onCommit({ sessionId, cwd })}
                className="h-7 rounded-md px-2.5 text-[11px] text-content/50 hover:bg-content/8 hover:text-content"
              >
                Commit
              </button>
            ) : null}
            <button
              type="button"
              title="Review changes"
              onClick={() => onOpenDiff(undefined, { sessionId, cwd })}
              className="h-7 rounded-md bg-content/8 px-2.5 text-[11px] font-medium text-content/75 hover:bg-content/12 hover:text-content"
            >
              Review
            </button>
          </div>
        </div>
        <ul
          className={`scrollbar-none border-t border-content/5 py-1 ${
            expanded ? "max-h-64 overflow-y-auto" : ""
          }`}
        >
          {visibleFiles.map((file) => (
            <li key={file.relative}>
              <FileRow
                file={file}
                sessionId={sessionId}
                cwd={cwd}
                onOpenDiff={onOpenDiff}
              />
            </li>
          ))}
        </ul>
        {problem || (older && !undoLocked) ? (
          <p
            role={problem ? "alert" : undefined}
            className="border-t border-content/5 px-3 py-2 text-[11px] break-words text-amber-400"
          >
            {problem ??
              `${canUndoAll ? "Undo leaves" : "Undo is not offered because of"} ${older!.relative}: ${older!.why}`}
          </p>
        ) : null}
        {trashNote ? <div className="border-t border-content/5">{trashNote}</div> : null}
        {files.length > 3 ? (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
            className="flex h-8 w-full items-center gap-1.5 border-t border-content/5 px-3 text-left text-[11px] text-content/45 hover:bg-content/5 hover:text-content/70"
          >
            {expanded ? (
              <ChevronDown className="size-3.5" strokeWidth={1.75} />
            ) : (
              <ChevronRight className="size-3.5" strokeWidth={1.75} />
            )}
            <span>
              {expanded
                ? "Show fewer files"
                : `Show ${hiddenFileCount} more ${hiddenFileCount === 1 ? "file" : "files"}`}
            </span>
          </button>
        ) : null}
      </div>
      {asking ? (
        <UndoQuestion
          files={files}
          onClose={(undo) => {
            setAsking(false);
            if (undo) run("undo");
          }}
        />
      ) : null}
    </div>
  );
}

/** Undo takes back everything that changed during the turn, also what the person changed. So it names every file. */
function UndoQuestion({
  files: all,
  onClose,
}: {
  files: CheckpointFile[];
  onClose: (undo: boolean) => void;
}) {
  const files = all.filter((file) => !file.why);
  const left = all.filter((file) => file.why);
  const unrecorded = files.some((file) => file.recorded === false);
  return (
    <Modal title="Undo this turn?" size="sm" onClose={() => onClose(false)}>
      <div className="flex flex-col gap-3 p-4 text-[12px]">
        <p>
          {files.length === 1 ? "This file goes" : `These ${files.length} files go`}{" "}
          back to how {files.length === 1 ? "it was" : "they were"} before the
          turn. A file made since then is deleted.
        </p>
        <ul className="max-h-64 overflow-y-auto rounded-md border border-content/10 p-2">
          {files.map((file) => (
            <li key={file.relative} className="break-all py-0.5 font-mono text-[11px]">
              {file.relative}
              {file.recorded === false ? (
                <span className="font-sans text-amber-400"> · maybe yours</span>
              ) : null}
            </li>
          ))}
        </ul>
        {unrecorded ? (
          <p className="text-amber-400">
            “Maybe yours”: the agent reported no edit of this file. A command it
            ran changed it, or you did.
          </p>
        ) : null}
        {left.length ? (
          <div data-undo-leaves>
            <p>{left.length === 1 ? "This file stays" : `These ${left.length} files stay`} as {left.length === 1 ? "it is" : "they are"}:</p>
            <ul className="mt-1 max-h-40 overflow-y-auto rounded-md border border-content/10 p-2">
              {left.map((file) => (
                <li key={file.relative} className="break-words py-0.5 text-[11px]">
                  <span className="break-all font-mono">{file.relative}</span>: {file.why}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={() => onClose(false)}
            className="rounded-md px-3 py-1.5 hover:bg-content/8 active:scale-[0.97]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => onClose(true)}
            className="rounded-md bg-red-500/20 px-3 py-1.5 font-medium text-red-400 hover:bg-red-500/30 active:scale-[0.97]"
          >
            Undo {files.length === 1 ? "1 file" : `${files.length} files`}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Cached changes shared by the transcript card and compact review button. */
function useSessionReviewFiles(
  sessionId: string,
  cwd: string,
  enabled: boolean,
  busy: boolean,
  editedPaths?: readonly string[],
) {
  const editScope =
    editedPaths === undefined ? undefined : JSON.stringify(editedPaths);
  const valid = !!sessionId && !!cwd && cwd !== "~";
  const subscribe = useCallback(
    (listener: () => void) =>
      valid && enabled && !busy
        ? sessionReviewCache.subscribe(sessionId, cwd, editScope, listener)
        : () => {},
    [valid, enabled, busy, sessionId, cwd, editScope],
  );
  const getSnapshot = useCallback(
    () =>
      valid && !busy
        ? sessionReviewCache.getSnapshot(sessionId, cwd)
        : EMPTY_SESSION_REVIEW,
    [valid, busy, sessionId, cwd],
  );
  const { files, error } = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getSnapshot,
  );
  const filesRef = useRef(files);
  filesRef.current = files;
  useEffect(() => {
    if (valid && busy) sessionReviewCache.startTurn(sessionId, cwd);
  }, [valid, busy, sessionId, cwd]);
  const load = useCallback(() => {
    if (valid) void sessionReviewCache.refresh(sessionId, cwd);
  }, [valid, sessionId, cwd]);
  const setFiles = useCallback(
    (next: CheckpointFile[]) =>
      sessionReviewCache.setFiles(sessionId, cwd, next),
    [sessionId, cwd],
  );

  return { files, setFiles, error, load, filesRef };
}

export type SessionChangeTotals = {
  files: number;
  additions: number;
  deletions: number;
};

/**
 * A session's recorded changes as one summary. A running turn keeps the
 * last settled summary, so the count does not drop out and back each turn.
 */
export function useSessionChangeTotals(
  sessionId: string,
  cwd: string,
  {
    enabled = true,
    busy = false,
    editedPaths,
  }: Pick<Props, "enabled" | "busy" | "editedPaths"> = {},
): SessionChangeTotals | null {
  const { files } = useSessionReviewFiles(
    sessionId,
    cwd,
    enabled,
    busy,
    editedPaths,
  );
  const settled = useRef<{
    key: string;
    totals: SessionChangeTotals | null;
  } | null>(null);
  const key = JSON.stringify([sessionId, cwd]);
  if (settled.current?.key !== key) settled.current = { key, totals: null };
  if (!busy) {
    const previous = settled.current.totals;
    const totals = sumChanges(files);
    settled.current.totals =
      files.length === 0
        ? null
        : previous?.files === files.length &&
            previous.additions === totals.additions &&
            previous.deletions === totals.deletions
          ? previous
          : { files: files.length, ...totals };
  }
  return settled.current.totals;
}

function sumChanges(files: CheckpointFile[]) {
  return files.reduce(
    (sum, file) => ({
      additions: sum.additions + file.additions,
      deletions: sum.deletions + file.deletions,
    }),
    { additions: 0, deletions: 0 },
  );
}

function FileRow({
  file,
  sessionId,
  cwd,
  onOpenDiff,
}: {
  file: CheckpointFile;
  sessionId: string;
  cwd: string;
  onOpenDiff: (
    path?: string,
    session?: { sessionId: string; cwd: string },
  ) => void;
}) {
  const name = basename(file.relative);
  return (
    <button
      type="button"
      title={file.relative}
      onClick={() => onOpenDiff(file.path, { sessionId, cwd })}
      className="flex h-8 w-full min-w-0 items-center gap-2 px-3 text-left text-content/65 hover:bg-content/5 hover:text-content"
    >
      <FileTypeIcon name={name} isDir={false} size={15} />
      <span className="min-w-0 flex-1 truncate font-mono text-[12px]">
        {file.relative}
      </span>
      <DiffCounts file={file} />
    </button>
  );
}

function DiffCounts({ file }: { file: CheckpointFile }) {
  if (!file.exact) {
    return (
      <span
        title="This older checkpoint has no exact before/after diff"
        className="shrink-0 text-[11px] font-medium text-content/45"
      >
        Diff unavailable
      </span>
    );
  }
  return (
    <span className="flex shrink-0 gap-2 font-sans text-[11px] font-semibold tabular-nums">
      <span className="text-diff-add-fg">+{formatInteger(file.additions)}</span>
      <span className="text-diff-del-fg">-{formatInteger(file.deletions)}</span>
    </span>
  );
}

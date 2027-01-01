import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  answerProjectFiles,
  isFolderOfFiles,
  isGitAddress,
  isGitSettings,
  isUnusualGitSettings,
  postponeProjectFiles,
  readProjectFile,
  subscribeProjectFiles,
  type ProjectFile,
  type ProjectFilesQuestion,
  type ProjectFilesReview,
} from "../../../integrations/harness/core/projectFiles";
import { visible } from "../../mobile/model/phoneToolApprovals";
import { LAYER } from "../../../shared/lib/layers";
import { isOwnDenial, useSettled } from "../../../shared/lib/oneAnswer";
import { OpenProjectReview } from "./ProjectSettingsNotice";

/** A passive check must never take focus. A run waiting on a decision always does. */
export function ProjectFilesDialog({ children }: { children?: ReactNode }) {
  const [queue, setQueue] = useState<readonly ProjectFilesQuestion[]>([]);
  const [reviewId, setReviewId] = useState<string>();
  useEffect(() => subscribeProjectFiles(setQueue), []);
  const current = queue[0];
  const paused = current?.later && current.id !== reviewId;
  useEffect(() => {
    if (current?.id !== reviewId || !current?.later) setReviewId(undefined);
  }, [current?.id, current?.later, reviewId]);
  return (
    <OpenProjectReview.Provider value={paused ? () => setReviewId(current.id) : null}>
      {children}
      {current && !paused ? <ReviewSheet current={current} waiting={queue.length - 1} /> : null}
    </OpenProjectReview.Provider>
  );
}

/**
 * Asks before a project's own agent settings take effect. What is allowed is the file, so the file is shown,
 * whole and as written, and a file too long for that must be opened to its end first. A folder that is asked about
 * as one, such as installed packages, is allowed by its list of files: the list must be opened to its end, and each
 * file in it can be opened, but need not be. The lines above a file are only a guide. Characters that would hide or reorder what is read are written out, as in every approval.
 * Mounted once per window. Escape and the scrim never allow anything.
 */
function ReviewSheet({ current, waiting }: { current: ProjectFilesQuestion; waiting: number }) {
  const [busy, setBusy] = useState(false);
  /** The parts read of each file that is not shown at once. */
  const [opened, setOpened] = useState<Record<string, string[]>>({});
  const denyRef = useRef<HTMLButtonElement>(null);
  const settled = useSettled(current.id);

  useEffect(() => {
    denyRef.current?.focus();
  }, [current.id, current.later]);

  const leave = () => {
    if (current.later) postponeProjectFiles();
    else void answerProjectFiles(current.id, false);
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" && !(event.repeat && event.key === "Enter")) return;
      event.preventDefault();
      event.stopPropagation();
      // A key held down since the question before is no answer to this one.
      if (event.repeat) return;
      leave();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [current.id, current.later]);

  const { cwd, files } = current.review;
  const changed = files.some((file) => file.added);
  const git = files.every(isGitSettings);
  const address = files.every(isGitAddress);
  const unusual = files.every(isUnusualGitSettings);
  const unseenGit = git && files.some((file) => file.parts === 0);
  const kind = git ? "Git" : "agent";
  const unread = files.filter((file) => file.text === undefined && (opened[keyOf(file)]?.length ?? 0) < file.parts);
  const unseen = files.filter((file) => file.parts === 0);
  const allow = async () => {
    setBusy(true);
    try {
      await answerProjectFiles(current.id, true);
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0" style={{ zIndex: LAYER.dialog }}>
      <div className="dialog-scrim absolute inset-0 z-0 bg-black/30" onMouseDown={(event) => isOwnDenial(event) && leave()} />
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={`Allow this project's ${kind} settings?`}
        data-testid="project-files"
        onMouseDown={(event) => event.stopPropagation()}
        className="popover-backdrop absolute z-[1] left-1/2 top-1/2 flex max-h-[min(36rem,calc(100vh-24px))] w-[min(520px,calc(100vw-24px))] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 overflow-auto rounded-xl border border-content/10 p-4 shadow-xl"
      >
        <h2 className="shrink-0 text-[13px] font-semibold leading-tight text-content">
          {changed ? `This project’s ${kind} settings changed` : `Allow this project’s ${kind} settings?`}
        </h2>
        <div key={current.id} className="flex min-h-16 flex-col gap-3 overflow-y-auto overscroll-contain pr-1 [overflow-wrap:anywhere]" tabIndex={0}>
          <div className="flex flex-col gap-1">
            <p className="break-all font-mono text-[11px] leading-snug text-content/55">{visible(cwd)}</p>
            <p className="text-[12px] leading-snug text-content/70">
              {unseenGit
                ? "Ante couldn’t look at all of this project’s Git settings, so it doesn’t know what they would do."
                : address
                ? "Git is about to connect to a repository in a folder on this Mac, and can run the hooks in it. Allow it only if you know that repository."
                : unusual
                ? "This project’s Git settings are unusual: Ante doesn’t know all of them, or they lead out of its folder. None is known to start a program. Allow them only if you set them up yourself or trust who made this folder."
                : git
                  ? "With these settings Git starts programs by itself: when you stage, commit or switch here, and when an agent uses Git. Allow them only if you set them up yourself or trust who made this folder."
                : "Agents can follow these files without asking. Only allow files you trust."}{" "}
              {current.later
                ? "Agents and habits that need them are paused."
                : git
                  ? "If you don’t, nothing is done."
                  : "Declining stops this run."}
            </p>
            {unseen.length ? (
              <p data-testid="project-files-unseen" className="text-[12px] leading-snug text-content">
                {unseen.length === 1 ? "One file or folder" : `${unseen.length} files or folders`} could not be read. Approval stays blocked until all files are readable.
              </p>
            ) : null}
            {unread.length ? (
              <p data-testid="project-files-unread" className="text-[12px] leading-snug text-content">
                {unread.length === 1 ? "One file is" : `${unread.length} files are`} too long to show at once. Open every part to continue.
              </p>
            ) : null}
          </div>
          {files.map((file) => (
            <FileView
              key={keyOf(file)}
              file={file}
              review={current.review}
              parts={opened[keyOf(file)] ?? []}
              onPart={(at, text) =>
                setOpened((all) => {
                  const parts = all[keyOf(file)] ?? [];
                  return parts.length === at ? { ...all, [keyOf(file)]: [...parts, text] } : all;
                })
              }
            />
          ))}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          {waiting ? (
            <span className="mr-auto text-[11px] text-content/55">{waiting} more waiting</span>
          ) : null}
          <button
            ref={denyRef}
            type="button"
            onClick={(event) => isOwnDenial(event) && leave()}
            className="rounded-md px-3 py-1.5 text-[12px] text-content/70 hover:bg-content/8 hover:text-content"
          >
            {current.later ? "Decide later" : "Don’t allow"}
          </button>
          <button
            type="button"
            disabled={!settled || busy || unread.length > 0 || unseen.length > 0}
            onClick={() => void allow()}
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

const keyOf = (file: ProjectFile) => `${file.path}:${file.digest}`;

const NOTE = "text-[11px] leading-snug text-content/50";
const TEXT = "whitespace-pre-wrap break-words rounded-md border border-content/10 px-2 py-1.5 font-mono text-[11px] leading-snug text-content/80";

function FileView(props: {
  file: ProjectFile;
  review: ProjectFilesReview;
  parts: readonly string[];
  onPart: (at: number, text: string) => void;
}) {
  const { file, review, parts } = props;
  const folder = isFolderOfFiles(file);
  const prefix = "Without asking: ";
  const grouped = file.allows.length > 1 && file.allows.every((line) => line.startsWith(prefix));
  return (
    <div className="flex flex-col gap-1">
      <p className="break-all font-mono text-[11px] leading-snug text-content/75">{visible(file.path)}</p>
      {file.added ? (
        <p className={NOTE}>New rules are marked. Other changes may be missing from this summary.</p>
      ) : null}
      <p className={NOTE}>{file.parts ? (grouped ? "Without asking · partial summary" : "Summary · may be incomplete") : "This could not be read, so it cannot be shown."}</p>
      <ul data-testid="project-file-guide" className="flex flex-col gap-0.5 rounded-md bg-content/5 px-2 py-1.5 text-[11px] leading-snug text-content/80">
        {file.allows.map((line, index) => (
          <li key={index} className="whitespace-pre-wrap break-words">
            {file.added?.includes(line) ? <strong className="font-medium">New: </strong> : null}
            {visible(grouped ? line.slice(prefix.length) : line)}
          </li>
        ))}
      </ul>
      {file.parts ? <p className={NOTE}>{folder ? "Files covered" : "Full file · approval covers everything below"}</p> : null}
      {file.text !== undefined ? (
        <pre data-testid="project-file-raw" className={TEXT}>
          {visible(file.text)}
        </pre>
      ) : (
        <Parts
          total={file.parts}
          texts={parts}
          read={async (at) => props.onPart(at, (await readProjectFile(review, file, at)).text)}
          open={folder ? "Open the list" : "Open the file"}
          show={folder ? (texts) => <FolderList file={file} review={review} list={texts.join("")} /> : undefined}
        />
      )}
    </div>
  );
}

/** A text read part by part, in order, so that none is passed over. */
function Parts(props: {
  total: number;
  texts: readonly string[];
  read: (at: number) => Promise<void>;
  open: string;
  show?: (texts: readonly string[]) => React.ReactNode;
}) {
  const { total, texts } = props;
  const [error, setError] = useState<string>();
  const [reading, setReading] = useState(false);
  const next = async () => {
    setReading(true);
    setError(undefined);
    await props.read(texts.length).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)));
    setReading(false);
  };
  return (
    <>
      {texts.length === 0 ? null : props.show ? (
        props.show(texts)
      ) : (
        <pre data-testid="project-file-raw" className={TEXT}>
          {texts.map((text, at) => (
            <Fragment key={at}>{visible(text)}</Fragment>
          ))}
        </pre>
      )}
      {error ? (
        <p role="alert" className="text-[11px] leading-snug text-content/70">
          {error}
        </p>
      ) : null}
      {texts.length < total ? (
        <button
          type="button"
          disabled={reading}
          onClick={() => void next()}
          className="self-start rounded-md border border-content/15 px-2 py-1 text-[11px] text-content/80 hover:bg-content/8"
        >
          {texts.length ? `Open the next part (${texts.length + 1} of ${total})` : total > 1 ? `${props.open} (${total} parts)` : props.open}
        </button>
      ) : null}
    </>
  );
}

/** Each line is a file that can be opened. */
function FolderList({ file, review, list }: { file: ProjectFile; review: ProjectFilesReview; list: string }) {
  const [entries, setEntries] = useState<Record<number, { texts: string[]; total: number } | null>>({});
  return (
    <ul data-testid="project-file-raw" className="flex flex-col rounded-md border border-content/10 px-2 py-1.5">
      {list.replace(/\n$/, "").split("\n").map((line, at) => {
        const entry = entries[at];
        return (
          <li key={at} className="flex flex-col gap-1">
            <button
              type="button"
              aria-expanded={!!entry}
              onClick={() => setEntries((all) => ({ ...all, [at]: entry ? null : { texts: [], total: 1 } }))}
              className="break-all text-left font-mono text-[11px] leading-snug text-content/80 hover:text-content"
            >
              {visible(line)}
            </button>
            {entry ? (
              <Parts
                total={entry.total}
                texts={entry.texts}
                open="Open this file"
                read={async (part) => {
                  const { text, parts } = await readProjectFile(review, file, part, at);
                  setEntries((all) => ({ ...all, [at]: { texts: [...entry.texts, text], total: parts } }));
                }}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

import { useCallback, useEffect, useState } from "react";
import { Modal } from "../../../shared/ui/Modal";
import { visible } from "../../mobile/model/phoneToolApprovals";
import { soulChangeDetail } from "../../agent-app/model/agentApp";
import {
  ANTE_FILES_REVIEW_EVENT,
  resetAnteFilesAnnouncements,
  reviewAnteFiles,
  verifyAnteFiles,
  type AnteFileChange,
  type AnteFilesReview,
} from "../model/anteFiles";
import { ackAttention } from "../../mobile/model/operatorLink";

/** The diff the owner reviews: what the app last signed against what is on disk now. */
export function changeDiff(change: AnteFileChange): string {
  if (change.kind === "added") return `+ new file\n${soulChangeDetail("", change.current ?? "")}`;
  if (change.kind === "removed") return "- the file was deleted";
  if (change.signed == null) return `(no signed copy to compare with)\n${soulChangeDetail("", change.current ?? "")}`;
  return soulChangeDetail(change.signed, change.current ?? "");
}

/**
 * Shown on the desktop only, when an Ante's soul, habits, memory or topic notes changed outside the app
 * (a turn's file edit, a shell command): nothing from them was used. Accept signs what is shown;
 * Revert puts the last signed copies back (and sets an added file aside).
 */
export function AnteFilesReviewDialog() {
  const [queue, setQueue] = useState<AnteFilesReview[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const onReview = (event: Event) => {
      const review = (event as CustomEvent<AnteFilesReview>).detail;
      setQueue((current) => [...current.filter((entry) => entry.anteId !== review.anteId), review]);
    };
    window.addEventListener(ANTE_FILES_REVIEW_EVENT, onReview);
    return () => window.removeEventListener(ANTE_FILES_REVIEW_EVENT, onReview);
  }, []);
  const review = queue[0];
  const done = useCallback((anteId: string) => setQueue((current) => current.filter((entry) => entry.anteId !== anteId)), []);
  if (!review) return null;
  const decide = async (decision: "accept" | "revert") => {
    setBusy(true);
    setError("");
    try {
      const report = await reviewAnteFiles(review.anteId, decision, review.report.seen);
      if (!report.ok) throw new Error("The files still do not match their signature.");
      if (review.attentionId) await ackAttention(review.attentionId).catch(() => undefined);
      resetAnteFilesAnnouncements();
      done(review.anteId);
    } catch (reason) {
      setError(String(reason instanceof Error ? reason.message : reason));
      // Shows what is there now, so that the next decision is about that.
      const report = await verifyAnteFiles(review.anteId);
      setQueue((current) => current.map((entry) => (entry.anteId === review.anteId ? { ...entry, report } : entry)));
    } finally {
      setBusy(false);
    }
  };
  const failed = !review.report.seen;
  const canRevert = !failed && review.report.manifest === "valid" && review.report.changes.every((change) => change.revertible);
  return (
    <Modal
      title="Ante files changed outside Ante: review"
      description="Nothing from these files was used. Habits stay paused until you decide."
      size="lg"
      fitViewport
      onClose={() => {
        // Closing leaves them unused; the next check shows this again after a restart.
        done(review.anteId);
      }}
    >
      <div className="flex flex-col gap-3 px-4 pb-4 pt-2 font-sans text-[13px]">
        {failed ? (
          <p className="text-content/70">Ante couldn’t check these files, so there is nothing to accept yet. Close this and try again.</p>
        ) : review.report.manifest !== "valid" ? (
          <p className="text-content/70">
            The signature of this Ante's files is {review.report.manifest === "missing" ? "missing" : "not valid"}, so
            there is no earlier version to compare with. Accept only if you recognise the files below.
          </p>
        ) : null}
        {review.report.changes.map((change) => (
          <section key={change.file} className="rounded-lg border border-content/10">
            <header className="flex items-center justify-between px-3 py-1.5 text-[12px] font-medium">
              <span>{visible(change.file)}</span>
              <span className="text-content/50">{change.kind}</span>
            </header>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap border-t border-content/10 px-3 py-2 font-mono text-[12px] leading-snug">
              {visible(changeDiff(change))}
            </pre>
          </section>
        ))}
        {error ? <p className="text-[12px] text-red-500">{error}</p> : null}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            disabled={busy || !canRevert}
            title={canRevert ? undefined : "There is no signed copy of every changed file to restore."}
            onClick={() => void decide("revert")}
            className="rounded-lg px-3 py-1.5 text-[12px] text-content/70 hover:text-content disabled:opacity-40"
          >
            Revert
          </button>
          <button
            type="button"
            disabled={busy || failed}
            title={failed ? "The files could not be read, so nothing is shown that could be signed." : undefined}
            onClick={() => void decide("accept")}
            className="rounded-lg bg-selection px-3 py-1.5 text-[12px] font-medium hover:bg-selection-hover disabled:opacity-40"
          >
            Accept and sign
          </button>
        </div>
      </div>
    </Modal>
  );
}

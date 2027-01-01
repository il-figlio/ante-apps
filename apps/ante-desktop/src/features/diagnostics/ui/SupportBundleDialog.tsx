import { useCallback, useEffect, useReducer, useState } from "react";
import { Modal } from "../../../shared/ui/Modal";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { FolderOpen, Loader } from "../../../shared/ui/icons";
import { revealPath } from "../../../platform/tauri/fs";
import {
  errorMessage,
  exportDiagnostics,
  formatBytes,
  kindLabel,
  pickDiagnosticsDestination,
  previewDiagnostics,
  type DiagnosticsEntry,
} from "../model/diagnosticsApi";
import {
  bundleReducer,
  canClose,
  initialBundleState,
} from "../model/supportBundleFlow";

/**
 * Lists exactly what a support bundle will contain, lets the user pick where
 * to save it, and reveals the result in Finder. Nothing is written until the
 * user picks a destination.
 */
export function SupportBundleDialog({ onClose }: { onClose: () => void }) {
  const [state, dispatch] = useReducer(bundleReducer, initialBundleState);
  // Free-form logs are off unless the person turns them on, after reading the warning.
  const [includeLogs, setIncludeLogs] = useState(false);

  const toggleLogs = useCallback((next: boolean) => {
    setIncludeLogs(next);
    previewDiagnostics(next).then(
      (preview) => dispatch({ type: "preview-refreshed", preview }),
      () => {},
    );
  }, []);

  useEffect(() => {
    let cancelled = false;
    previewDiagnostics().then(
      (preview) => {
        if (!cancelled) dispatch({ type: "previewed", preview });
      },
      (error: unknown) => {
        if (!cancelled)
          dispatch({ type: "preview-failed", error: errorMessage(error) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const close = useCallback(() => {
    if (canClose(state)) onClose();
  }, [state, onClose]);

  const onSave = useCallback(async () => {
    if (state.phase !== "ready") return;
    const suggestedName = state.preview.suggestedName;
    dispatch({ type: "export-started" });
    try {
      const dest = await pickDiagnosticsDestination(suggestedName);
      if (!dest) {
        dispatch({ type: "export-cancelled" });
        return;
      }
      const result = await exportDiagnostics(dest, includeLogs);
      dispatch({ type: "exported", result });
    } catch (error) {
      dispatch({ type: "export-failed", error: errorMessage(error) });
    }
  }, [state, includeLogs]);

  return (
    <Modal
      onClose={close}
      title="Support bundle"
      description="A zip of versions, stages and error codes to attach to a bug report"
      size="md"
      fitViewport
    >
      <div className="flex flex-col gap-4 px-4 pt-3 pb-4 text-[13px]">
        {state.phase === "loading" ? (
          <p className="flex items-center gap-2 text-content/50">
            <Loader className="size-3.5 animate-spin" aria-hidden />
            Checking what would be included…
          </p>
        ) : null}

        {state.phase === "unavailable" ? (
          <p role="alert" className="text-red-400">
            {state.error}
          </p>
        ) : null}

        {state.phase === "ready" ||
        state.phase === "exporting" ||
        state.phase === "done" ? (
          <>
            <section aria-label="Included files">
              <h3 className="mb-1.5 text-[12px] font-medium text-content/70">
                Included · {formatBytes(state.preview.totalBytes)} before
                zipping
              </h3>
              <ul className="divide-y divide-content/5 rounded-md border border-content/10">
                {state.preview.files.map((file) => (
                  <FileRow key={file.path} file={file} />
                ))}
              </ul>
              <p className="mt-1.5 text-[12px] leading-relaxed text-content/45">
                Text files are trimmed to their most recent part, your home
                folder is shown as ~, and anything that looks like a token or
                password is replaced before the file is written.
              </p>
            </section>
            {state.phase === "ready" ? (
              <section aria-label="Logs">
                <label className="flex items-start gap-2 text-[12px] text-content/70">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={includeLogs}
                    onChange={(event) => toggleLogs(event.target.checked)}
                  />
                  <span>Include logs</span>
                </label>
                {includeLogs ? (
                  <p
                    role="note"
                    className="mt-1 text-[12px] leading-relaxed text-amber-400"
                  >
                    {state.preview.logsWarning}
                  </p>
                ) : null}
              </section>
            ) : null}
            <section aria-label="Never included">
              <h3 className="mb-1.5 text-[12px] font-medium text-content/70">
                Never included
              </h3>
              <ul className="list-disc space-y-0.5 pl-4 text-[12px] text-content/55">
                {state.preview.excluded.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </section>
          </>
        ) : null}

        {state.phase === "ready" && state.error ? (
          <p role="alert" className="text-[12px] text-red-400">
            {state.error}
          </p>
        ) : null}

        {state.phase === "done" ? (
          <p role="status" className="text-[12px] text-content/70">
            Saved {formatBytes(state.result.bytes)} to{" "}
            <span className="break-all font-mono text-content/55">
              {state.result.path}
            </span>
          </p>
        ) : null}

        <div className="flex items-center justify-end gap-2">
          {state.phase === "done" ? (
            <SecondaryButton
              onClick={() => void revealPath(state.result.path).catch(() => {})}
            >
              <FolderOpen className="size-3.5" aria-hidden />
              Reveal in Finder
            </SecondaryButton>
          ) : null}
          <SecondaryButton onClick={close} disabled={!canClose(state)}>
            {state.phase === "done" ? "Done" : "Cancel"}
          </SecondaryButton>
          {state.phase === "ready" || state.phase === "exporting" ? (
            <SecondaryButton
              onClick={() => void onSave()}
              disabled={state.phase === "exporting"}
            >
              {state.phase === "exporting" ? (
                <Loader className="size-3.5 animate-spin" aria-hidden />
              ) : null}
              {state.phase === "exporting" ? "Saving…" : "Save bundle…"}
            </SecondaryButton>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}

function FileRow({ file }: { file: DiagnosticsEntry }) {
  return (
    <li className="flex items-baseline gap-2 px-2.5 py-1.5">
      <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-content/80">
        {file.path}
      </span>
      <span className="shrink-0 text-[11px] text-content/40">
        {kindLabel(file.kind)}
        {file.truncated ? " · recent part" : ""}
      </span>
      <span className="w-14 shrink-0 text-right text-[11px] tabular-nums text-content/50">
        {formatBytes(file.bytes)}
      </span>
    </li>
  );
}

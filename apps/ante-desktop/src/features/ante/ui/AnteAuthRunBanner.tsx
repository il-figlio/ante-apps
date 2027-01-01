import { useState } from "react";
import {
  cancelAnteAuth,
  submitAntePaste,
  type AnteActiveRun,
} from "../connections/anteAuthController";
import { inputClass, SmallButton } from "./primitives";

/**
 * The in-progress sign-in: "finish in your browser", Cancel, and the
 * paste-code fallback. Shared by the picker and Settings.
 */
export function AnteAuthRunBanner({
  active,
  compact = false,
}: {
  active: AnteActiveRun;
  compact?: boolean;
}) {
  const [paste, setPaste] = useState("");
  const pasting = active.state.phase === "paste";
  const submit = () => {
    const code = paste;
    void submitAntePaste(code).then((sent) => sent && setPaste((current) => (current === code ? "" : current)));
  };
  const verb =
    active.kind === "login" ? "Finish sign-in in your browser" : active.kind === "key" ? "Saving the API key…" : "Signing out…";
  return (
    <div
      className={`border border-content/10 bg-content/3 ${
        compact ? "rounded-lg px-2.5 py-2" : "rounded-xl px-4 py-3.5"
      }`}
      role="status"
    >
      <div className="flex items-center gap-3">
        <div
          className={`min-w-0 flex-1 text-content ${compact ? "text-[12px]" : "text-[13px]"}`}
        >
          {pasting ? "Paste the code from your browser" : verb}
          <span className="ml-2 text-[11px] text-content/45">{active.name}</span>
        </div>
        <SmallButton onClick={cancelAnteAuth}>Cancel</SmallButton>
      </div>
      {pasting ? (
        <div className="mt-2 flex flex-col gap-2">
          <div className="flex gap-2">
            <input
              className={inputClass}
              aria-label="Code from your browser"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={paste}
              onChange={(e) => setPaste(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter" && paste.trim()) submit();
              }}
            />
            <SmallButton disabled={!paste.trim()} onClick={submit}>
              Submit
            </SmallButton>
          </div>
          <p className="text-[11px] text-content/45">
            The response goes directly to the official CLI. Ante does not save
            it.
          </p>
        </div>
      ) : null}
    </div>
  );
}

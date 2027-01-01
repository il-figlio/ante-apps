import type { RefObject } from "react";
import { useDictation } from "../hooks/useDictation";
import { formatElapsed } from "../model/insert";
import { voiceReasonText } from "../model/voiceMachine";
import type { VoiceApi } from "../model/voiceApi";
import { VoiceButton } from "./VoiceButton";
import { VoiceWaveform, readAccent } from "./VoiceWaveform";

/**
 * The mic button for one composer, with the waveform and timer while listening. It is given the field the words
 * go into and a way to tell the host a take is running (so Send can be disabled). It is never given a submit
 * function: dictation inserts text and the owner sends it.
 */
export function DictationControl({
  fieldRef,
  color,
  onActiveChange,
  api,
  compact = false,
  className = "",
}: {
  fieldRef: RefObject<HTMLTextAreaElement | HTMLInputElement | null>;
  /** An Ante's identity colour (hsl or hex); the theme accent when omitted. */
  color?: string;
  onActiveChange?: (active: boolean) => void;
  api?: VoiceApi;
  /** A narrow row (the floating chat): a shorter waveform and no Esc button. */
  compact?: boolean;
  className?: string;
}) {
  const d = useDictation({ fieldRef, onActiveChange, api });
  if (!d.visible) return null;
  const { model } = d;
  const live = model.state === "listening" || model.state === "processing";
  const line = model.state === "error" ? voiceReasonText(model.reason) : (model.notice ?? "");
  return (
    <div className={`flex min-w-0 items-center gap-1.5 ${className}`} data-dictation>
      <VoiceButton
        model={model}
        reducedMotion={d.reducedMotion}
        shortcut={d.shortcut}
        onToggle={d.toggle}
        onDown={d.gestureDown}
        onUp={d.gestureUp}
      />
      {live ? (
        <>
          <VoiceWaveform levels={d.levels} meter={d.meter} reducedMotion={d.reducedMotion} processing={model.state === "processing"} compact={compact} color={color ?? readAccent()} />
          <span className="text-[11px] tabular-nums text-content/55" aria-hidden>
            {formatElapsed(d.elapsedMs)}
          </span>
          {/* Screen readers get the elapsed time, at most every 10 seconds, never the level. */}
          <span className="sr-only" role="status" aria-live="polite">
            {`Dictating, ${Math.floor(d.elapsedMs / 10_000) * 10} seconds`}
          </span>
          {compact ? null : (
          <button
            type="button"
            aria-label="Cancel dictation"
            title="Cancel (Esc)"
            onMouseDown={(e) => e.preventDefault()}
            onClick={d.cancel}
            className="rounded px-1 text-[11px] text-content/45 hover:bg-content/8 hover:text-content"
          >
            Esc
          </button>
          )}
        </>
      ) : null}
      {!live && line ? (
        <span role={model.state === "error" ? "alert" : "status"} className="max-w-56 truncate text-[11px] text-content/50" title={line}>
          {line}
        </span>
      ) : null}
    </div>
  );
}

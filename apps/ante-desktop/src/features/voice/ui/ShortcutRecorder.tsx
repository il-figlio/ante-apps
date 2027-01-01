import { useState } from "react";
import { DEFAULT_SHORTCUT, recordShortcut, shortcutLabel } from "../model/shortcut";

/** Click, then press the keys. Needs at least one modifier, so a bare key can never eat typing. */
export function ShortcutRecorder({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const [recording, setRecording] = useState(false);
  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        aria-label={`Dictation shortcut: ${shortcutLabel(value)}`}
        onClick={() => setRecording(true)}
        onBlur={() => setRecording(false)}
        onKeyDown={(e) => {
          if (!recording) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.key === "Escape") return setRecording(false);
          const next = recordShortcut(e.nativeEvent);
          if (next) {
            onChange(next);
            setRecording(false);
          }
        }}
        className="h-7 min-w-24 rounded-md border border-content/15 px-2 text-[12px] text-content hover:bg-content/8"
      >
        {recording ? "Press keys…" : shortcutLabel(value)}
      </button>
      {value !== DEFAULT_SHORTCUT ? (
        <button type="button" onClick={() => onChange(DEFAULT_SHORTCUT)} className="text-[11px] text-content/45 hover:text-content">
          Reset
        </button>
      ) : null}
    </div>
  );
}

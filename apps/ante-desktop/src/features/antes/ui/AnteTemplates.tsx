import { useState } from "react";
import { askFirst } from "../../../platform/tauri/askFirst";
import type { AnteFile } from "../model/anteFiles";
import { templates, templateState, toggleTemplate } from "../model/anteTemplates";

export function AnteTemplates({
  file,
  text,
  disabled,
  onChange,
}: {
  file: AnteFile;
  text: string;
  disabled?: boolean;
  onChange: (edit: (current: string) => string) => Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  const title = file === "soul" ? "Soul" : "Memory";
  const toggle = async (sentence: string, remove?: string) => {
    setBusy(true);
    try {
      if (remove && !(await askFirst(`Remove “${sentence}” from ${title}?`, "Remove"))) return;
      await onChange(toggleTemplate(file, sentence, remove));
    } finally {
      setBusy(false);
    }
  };
  return (
    <fieldset
      disabled={disabled || busy}
      className="min-w-0 shrink-0 border-b border-stroke px-3 pb-2 text-[12px] leading-4"
    >
      <legend className="pb-1 pt-3 font-medium text-content/70">{title} templates · Optional</legend>
      {templates[file].map((sentence) => {
        const { checked, removable } = templateState(file, text, sentence);
        const manual = checked && !removable;
        return (
          <label
            key={sentence}
            className="flex cursor-pointer items-start gap-2 rounded-md py-1.5 text-content/85 hover:bg-content/5 has-[:disabled]:cursor-default"
          >
            <input
              type="checkbox"
              checked={checked}
              disabled={manual}
              onChange={() => void toggle(sentence, removable)}
              className="mt-0.5 size-3.5 shrink-0 accent-accent"
            />
            <span>{sentence}{manual && <span className="text-content/60"> Edit in notes.</span>}</span>
          </label>
        );
      })}
    </fieldset>
  );
}

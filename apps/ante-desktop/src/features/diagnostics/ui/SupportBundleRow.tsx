import { useState } from "react";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { Archive } from "../../../shared/ui/icons";
import { SupportBundleDialog } from "./SupportBundleDialog";

/**
 * A settings row that opens the support bundle dialog. Styled like the
 * settings page's own rows (that component is private to SettingsView), so it
 * can be dropped into the About group.
 */
export function SupportBundleRow() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div
        data-setting-id="support-bundle"
        className="settings-row flex items-start gap-6 border-b border-content/5 px-4 py-3.5 last:border-b-0"
      >
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-content">
            Support bundle
          </div>
          <p className="mt-1 text-[12px] leading-relaxed text-content/45">
            Save logs and version details to a zip you can attach to a bug
            report. You see the file list first; nothing is sent anywhere.
          </p>
        </div>
        <div className="settings-row-control flex shrink-0 items-center gap-2">
          <SecondaryButton onClick={() => setOpen(true)}>
            <Archive className="size-3.5" strokeWidth={1.75} aria-hidden />
            Export…
          </SecondaryButton>
        </div>
      </div>
      {open ? <SupportBundleDialog onClose={() => setOpen(false)} /> : null}
    </>
  );
}

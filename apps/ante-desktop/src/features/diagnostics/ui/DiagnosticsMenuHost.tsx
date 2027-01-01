import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useState } from "react";
import { SupportBundleDialog } from "./SupportBundleDialog";

/** Opens the support bundle dialog from Help › Export Diagnostics…. Every window
 * hears the menu event; only the focused one opens the dialog. */
export function DiagnosticsMenuHost() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen("help_export_diagnostics", () => {
      // The window's focus, not the document's: focus inside a preview or
      // plugin child webview leaves this document unfocused.
      void getCurrentWindow()
        .isFocused()
        .then((focused) => {
          if (focused && !disposed) setOpen(true);
        })
        .catch(() => {});
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  return open ? <SupportBundleDialog onClose={() => setOpen(false)} /> : null;
}

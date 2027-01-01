import type { InstalledUpdate } from "../../model/updateNotice";
import { UpdateRailCard } from "../rail/UpdateRailCard";

// The sidebar only shows the "Updated to X" card after an install. Available updates are offered by the
// non-blocking banner (features/updates/ui/UpdateBanner.tsx) and Settings > About > Updates, which share one
// state machine, so there is exactly one place that checks for and installs an update.
export function SidebarUpdateFooter({
  update,
  onOpenWhatsNew,
  onDismissUpdate,
}: {
  update?: InstalledUpdate | null;
  onOpenWhatsNew?: (version: string) => void;
  onDismissUpdate?: () => void;
}) {
  if (!update || !onOpenWhatsNew || !onDismissUpdate) return null;
  return (
    <div className="flex flex-col gap-1.5 p-2 pb-0">
      <UpdateRailCard update={update} onOpen={onOpenWhatsNew} onDismiss={onDismissUpdate} />
    </div>
  );
}

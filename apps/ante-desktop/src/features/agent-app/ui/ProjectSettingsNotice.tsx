import { createContext, useContext } from "react";
import { Shield } from "../../../shared/ui/icons";

/** The launch scan has no waiting user action. Keep it next to Settings. */
export const OpenProjectReview = createContext<(() => void) | null>(null);

export function ProjectSettingsNotice() {
  const open = useContext(OpenProjectReview);
  if (!open) return null;
  return (
    <button
      type="button"
      onClick={open}
      aria-haspopup="dialog"
      title="Project settings are paused until you review them"
      className="flex min-h-8 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-xs font-medium text-content/75 hover:bg-content/5 hover:text-content focus-visible:ring-1 focus-visible:ring-accent"
    >
      <Shield className="size-4 shrink-0" />
      <span>Review project settings</span>
    </button>
  );
}

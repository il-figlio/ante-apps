import { createPortal } from "react-dom";
import { GlassBackdrop } from "../../../app/shell/titlebar/GlassBackdrop";
import { LAYER } from "../../../shared/lib/layers";
import { ArrowDownCircle, Loader, X } from "../../../shared/ui/icons";
import type { UpdateController, UpdateState } from "../model/updateMachine";
import { getUpdateController } from "../model/updatePlugin";
import { useUpdateState } from "../model/useUpdates";

/** Whether the banner shows: an update is waiting (or being installed) and the owner has not dismissed it this session. */
export function isBannerVisible(state: UpdateState): boolean {
  if (state.phase === "downloading" || state.phase === "installing") return true;
  if (!state.available) return false;
  if (state.phase !== "available" && state.phase !== "error") return false;
  return state.dismissedVersion !== state.available.version;
}

/**
 * Non-blocking, bottom right. It never installs by itself: "Install and relaunch" is the only thing that does,
 * and "Later" hides it until the next launch (Settings > About still offers the update).
 */
export function UpdateBannerView({ state, onInstall, onDismiss }: { state: UpdateState; onInstall: () => void; onDismiss: () => void }) {
  if (!isBannerVisible(state) || !state.available) return null;
  const busy = state.phase === "downloading" || state.phase === "installing";
  const installed = state.installedVersion === state.available.version;
  const label =
    state.phase === "installing"
      ? "Restarting…"
      : state.phase === "downloading"
        ? `Downloading${state.progress != null ? ` ${state.progress}%` : "…"}`
        : installed
          ? "Relaunch"
          : "Install and relaunch";
  return createPortal(
    <section
      role="status"
      aria-label="Update available"
      style={{ zIndex: LAYER.toast }}
      className="fixed bottom-3 right-3 isolate w-[min(340px,calc(100vw-24px))] overflow-hidden rounded-xl border border-content/10 text-content shadow-xl"
    >
      <GlassBackdrop />
      <div className="relative z-[1] px-3 py-2.5">
        <div className="flex items-start gap-2">
          <ArrowDownCircle className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
          <div className="min-w-0 flex-1">
            <div className="text-[12px] font-semibold leading-tight">Ante Desktop {state.available.version} is {installed ? "installed" : "available"}</div>
            <div className="mt-0.5 text-[11px] text-content/50">You have {state.currentVersion}.{state.channel === "owner" ? " Owner channel." : ""}</div>
          </div>
          {!busy ? (
            <button
              type="button"
              aria-label="Hide until next launch"
              className="grid size-6 shrink-0 place-items-center rounded-md text-content/40 hover:bg-content/10 hover:text-content"
              onClick={onDismiss}
            >
              <X className="size-3" strokeWidth={2} />
            </button>
          ) : null}
        </div>
        {state.available.notes ? (
          <pre data-testid="update-notes" className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-sans text-[11px] leading-relaxed text-content/65">
            {state.available.notes}
          </pre>
        ) : null}
        {state.lastError ? (
          <div role="alert" className="mt-2 text-[11px] text-red-400">
            {state.lastError}
          </div>
        ) : null}
        <div className="mt-2.5 flex items-center justify-end gap-2">
          {!busy ? (
            <button type="button" className="rounded-md px-2 py-1 text-[11px] text-content/60 hover:bg-content/10 hover:text-content" onClick={onDismiss}>
              Later
            </button>
          ) : null}
          <button
            type="button"
            disabled={busy}
            onClick={onInstall}
            className="flex items-center gap-1.5 rounded-md bg-accent px-2.5 py-1 text-[11px] font-medium text-white hover:opacity-90 disabled:cursor-default disabled:opacity-60"
          >
            {busy ? <Loader className="size-3 animate-spin" aria-hidden /> : null}
            {label}
          </button>
        </div>
      </div>
    </section>,
    document.body,
  );
}

export function UpdateBanner({ controller = getUpdateController() }: { controller?: UpdateController }) {
  const state = useUpdateState(controller);
  return <UpdateBannerView state={state} onInstall={() => void controller.install()} onDismiss={() => controller.dismiss()} />;
}

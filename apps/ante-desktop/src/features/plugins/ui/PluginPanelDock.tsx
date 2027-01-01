import { storeItem } from "../../../shared/lib/storedChange";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { IconButton } from "../../../app/shell/titlebar/TitleBar";
import { RefreshCw, X } from "../../../shared/ui/icons";
import { openPathWithDefaultApp } from "../../../platform/tauri/fs";
import { loadUiScale } from "../../settings/model/uiScale";
import { pluginLogPath } from "../model/plugins";
import {
  dismissPluginPanel,
  usePluginPanelUi,
} from "../model/pluginPanelStore";

const WIDTH_KEY = "ante.pluginPanel.width";
const MIN_WIDTH = 260;

function loadWidth(): number {
  try {
    const value = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(value) && value >= MIN_WIDTH ? value : 400;
  } catch {
    return 400;
  }
}

type Rect = { x: number; y: number; w: number; h: number };

function bodyBounds(el: HTMLElement): Rect {
  const r = el.getBoundingClientRect();
  const s = loadUiScale();
  return { x: r.left * s, y: r.top * s, w: r.width * s, h: r.height * s };
}

const sameRect = (a: Rect | null, b: Rect) =>
  !!a &&
  Math.abs(a.x - b.x) < 0.5 &&
  Math.abs(a.y - b.y) < 0.5 &&
  Math.abs(a.w - b.w) < 0.5 &&
  Math.abs(a.h - b.h) < 0.5;

/**
 * Docked plugin panel (G-7). The page is a native child webview labelled
 * `plugin-panel-<window>-<n>` (fresh per plugin) with no Tauri capabilities; this component only
 * reports where it goes, mirroring PreviewDock.
 */
export function PluginPanelDock({
  hidden,
  sessionId,
}: {
  hidden: boolean;
  sessionId?: string;
}) {
  const ui = usePluginPanelUi();
  const bodyRef = useRef<HTMLDivElement>(null);
  const created = useRef(false);
  const lastSeq = useRef(0);
  const lastRect = useRef<Rect | null>(null);
  const lastVisible = useRef(true);
  const [width, setWidth] = useState(loadWidth);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!ui.open || !bodyRef.current || ui.seq === lastSeq.current) return;
    lastSeq.current = ui.seq;
    setError(null);
    if (ui.message) {
      // A message (service starting / failed): no page in the dock.
      if (created.current) {
        created.current = false;
        void invoke("plugin_panel_close").catch(() => undefined);
      }
      return;
    }
    const bounds = bodyBounds(bodyRef.current);
    lastRect.current = bounds;
    created.current = true;
    invoke("plugin_panel_open", {
      cwd: ui.cwd,
      pluginId: ui.pluginId,
      panelId: ui.panelId,
      sessionId: sessionId ?? null,
      bounds,
    }).catch((reason) => {
      setError(String(reason));
      created.current = false;
    });
    // sessionId is pushed separately below.
  }, [ui.open, ui.seq, ui.cwd, ui.pluginId, ui.panelId, ui.message]);

  useEffect(() => {
    if (!ui.open || !created.current) return;
    void invoke("plugin_panel_set_session", {
      sessionId: sessionId ?? null,
    }).catch(() => undefined);
  }, [ui.open, sessionId]);

  useEffect(() => {
    if (ui.open) return;
    if (created.current) {
      created.current = false;
      lastSeq.current = 0;
      void invoke("plugin_panel_close").catch(() => undefined);
    }
  }, [ui.open]);

  useEffect(() => {
    if (!ui.open) return;
    let frame = 0;
    const tick = () => {
      frame = requestAnimationFrame(tick);
      const el = bodyRef.current;
      if (!el || !created.current) return;
      const covered =
        hidden ||
        !!document.querySelector('[role="dialog"], [aria-modal="true"]');
      if (covered !== !lastVisible.current) {
        lastVisible.current = !covered;
        void invoke("plugin_panel_set_visible", { visible: !covered }).catch(
          () => undefined,
        );
      }
      const next = bodyBounds(el);
      if (sameRect(lastRect.current, next)) return;
      lastRect.current = next;
      void invoke("plugin_panel_set_bounds", { bounds: next }).catch(
        () => undefined,
      );
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [ui.open, hidden]);

  if (!ui.open) return null;

  const startResize = (event: React.PointerEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    let latest = startWidth;
    const max = Math.max(MIN_WIDTH, window.innerWidth - 360);
    const move = (e: PointerEvent) => {
      latest = Math.min(
        max,
        Math.max(MIN_WIDTH, startWidth + (startX - e.clientX)),
      );
      setWidth(latest);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      try {
        storeItem(WIDTH_KEY, String(Math.round(latest)));
      } catch {
        // ignore
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <aside
      data-plugin-panel-dock=""
      aria-label={`Plugin panel: ${ui.title}`}
      className={`relative flex h-full min-h-0 shrink-0 flex-col border-l border-stroke bg-transparent ${hidden ? "hidden" : ""}`}
      style={{ width }}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize"
        onPointerDown={startResize}
      />
      <div className="flex h-9 shrink-0 items-center gap-1 px-2">
        <span
          className="min-w-0 flex-1 truncate text-xs text-content/65"
          title={`${ui.pluginId} · ${ui.panelId}`}
        >
          {ui.title}
        </span>
        {ui.message ? null : (
        <IconButton
          label="Refresh"
          onClick={() =>
            void invoke("plugin_panel_refresh").catch((reason) =>
              setError(String(reason)),
            )
          }
        >
          <RefreshCw className="size-4" />
        </IconButton>
        )}
        <IconButton label="Close panel" onClick={dismissPluginPanel}>
          <X className="size-4" />
        </IconButton>
      </div>
      <div ref={bodyRef} className="relative min-h-0 flex-1">
        {ui.message ? (
          <div className="flex h-full min-h-0 flex-col">
            <pre
              role="status"
              data-plugin-panel-message=""
              className="min-h-0 flex-1 overflow-auto p-3 font-sans text-xs break-words whitespace-pre-wrap text-content/75 select-text"
            >
              {ui.message}
            </pre>
            {ui.retry || ui.logsPluginId ? (
              <div className="flex shrink-0 gap-2 border-t border-stroke p-2 text-xs">
                {ui.retry ? (
                  <button
                    type="button"
                    data-plugin-panel-retry=""
                    onClick={ui.retry}
                    className="rounded px-2 py-1 text-content/80 hover:bg-content/8"
                  >
                    Retry
                  </button>
                ) : null}
                {ui.logsPluginId ? (
                  <button
                    type="button"
                    data-plugin-panel-open-logs=""
                    onClick={() => {
                      const id = ui.logsPluginId!;
                      void pluginLogPath(id)
                        .then(openPathWithDefaultApp)
                        .catch((reason) => setError(String(reason)));
                    }}
                    className="rounded px-2 py-1 text-content/80 hover:bg-content/8"
                  >
                    Open logs
                  </button>
                ) : null}
              </div>
            ) : null}
            {error ? (
              <div role="alert" data-plugin-panel-error="" className="shrink-0 px-3 pb-2 text-xs break-words text-red-400">
                {error}
              </div>
            ) : null}
          </div>
        ) : error ? (
          <div role="alert" className="p-3 text-xs break-words text-red-400">{error}</div>
        ) : null}
      </div>
    </aside>
  );
}

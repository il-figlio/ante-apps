import { storeItem } from "../../../shared/lib/storedChange";
import { invoke } from "@tauri-apps/api/core";
import { startVisibleInterval } from "../../../shared/hooks/useVisibleInterval";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useRef, useState } from "react";
import { IconButton } from "../../../app/shell/titlebar/TitleBar";
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  RefreshCw,
  X,
} from "../../../shared/ui/icons";
import { appLog } from "../../../integrations/harness/core/appLog";
import { loadUiScale } from "../../settings/model/uiScale";
import {
  freshLoadWatch,
  stepLoadWatch,
  type LoadWatch,
} from "../model/previewLoadWatch";
import {
  dismissPreview,
  setPreviewPage,
  usePreviewUi,
  type PreviewPageState,
} from "../model/previewStore";

const WIDTH_KEY = "ante.preview.width";
const MIN_WIDTH = 280;

function loadWidth(): number {
  try {
    const value = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(value) && value >= MIN_WIDTH ? value : 480;
  } catch {
    return 480;
  }
}

type Rect = { x: number; y: number; w: number; h: number };

/** The body's rect in the window's logical pixels (CSS px times the UI zoom). */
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
 * Docked preview pane. The page itself is a native child webview that the
 * backend positions over `bodyRef`; this component reports its rect every frame
 * it changes, so layout shifts, resizes and animations all follow.
 */
export function PreviewDock({ hidden }: { hidden: boolean }) {
  const ui = usePreviewUi();
  const bodyRef = useRef<HTMLDivElement>(null);
  const created = useRef(false);
  const lastSeq = useRef(0);
  const lastRect = useRef<Rect | null>(null);
  const lastVisible = useRef(true);
  const [width, setWidth] = useState(loadWidth);
  const [address, setAddress] = useState("");
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const page = ui.page;
  // Self-healing: a load that never finishes is retried once, then reported.
  const watch = useRef<LoadWatch>(freshLoadWatch());
  const [loadFailed, setLoadFailed] = useState(false);
  const loadFailedRef = useRef(false);
  loadFailedRef.current = loadFailed;
  const latest = useRef({ seq: ui.seq, open: ui.open, loading: page.loading, url: page.url || ui.url });
  latest.current = { seq: ui.seq, open: ui.open, loading: page.loading, url: page.url || ui.url };

  // Open or navigate whenever a link, chip or agent asks for a URL.
  useEffect(() => {
    if (!ui.open || !bodyRef.current || ui.seq === lastSeq.current) return;
    lastSeq.current = ui.seq;
    setError(null);
    const bounds = bodyBounds(bodyRef.current);
    lastRect.current = bounds;
    created.current = true;
    const openedAt = performance.now();
    let origin = "";
    try {
      origin = new URL(ui.url).origin;
    } catch {
      // logged without an origin
    }
    appLog("preview.panel_open", { origin, seq: ui.seq });
    invoke<PreviewPageState>("preview_open", {
      url: ui.url,
      cwd: ui.cwd ?? null,
      bounds,
    })
      .then((state) => {
        appLog("preview.panel_opened", {
          origin,
          ms: Math.round(performance.now() - openedAt),
        });
        setPreviewPage(state);
      })
      .catch((reason) => {
        appLog("preview.panel_error", {
          origin,
          ms: Math.round(performance.now() - openedAt),
          message: String(reason),
        });
        setError(String(reason));
        created.current = false;
      });
  }, [ui.open, ui.seq, ui.url, ui.cwd]);

  // Load watchdog: once a second, retry a stalled load once, then show Reload.
  useEffect(() => {
    if (!ui.open) {
      watch.current = freshLoadWatch();
      setLoadFailed(false);
      return;
    }
    const timer = startVisibleInterval(() => {
      const now = latest.current;
      if (!created.current) return;
      const { next, action } = stepLoadWatch(watch.current, {
        nav: now.seq,
        open: now.open,
        loading: now.loading,
        now: Date.now(),
      });
      watch.current = next;
      if (next.failed !== loadFailedRef.current) setLoadFailed(next.failed);
      let origin = "";
      try {
        origin = new URL(now.url).origin;
      } catch {
        // logged without an origin
      }
      if (action === "retry") {
        appLog("preview.retry", { origin, attempt: next.retries });
        void invoke("preview_navigate", { url: now.url }).catch(() => undefined);
      } else if (action === "failed") {
        appLog("preview.load_failed", { origin, retries: next.retries });
      }
      // The preview is a child webview: clicking into it blurs this one, so
      // gate on visibility only, or the watchdog stops while the user is in it.
    }, 1000, { requireFocus: false });
    return timer;
  }, [ui.open]);

  // Tear the webview down when the pane closes.
  useEffect(() => {
    if (ui.open) return;
    if (created.current) {
      created.current = false;
      lastSeq.current = 0;
      appLog("preview.panel_close");
      void invoke("preview_close").catch(() => undefined);
    }
  }, [ui.open]);

  // Follow layout, and step aside for full-screen views and dialogs.
  useEffect(() => {
    if (!ui.open) return;
    let frame = 0;
    const tick = () => {
      frame = requestAnimationFrame(tick);
      const el = bodyRef.current;
      if (!el || !created.current) return;
      const covered =
        hidden ||
        loadFailedRef.current ||
        !!document.querySelector('[role="dialog"], [aria-modal="true"]');
      if (covered !== !lastVisible.current) {
        lastVisible.current = !covered;
        void invoke("preview_set_visible", { visible: !covered }).catch(
          () => undefined,
        );
      }
      const next = bodyBounds(el);
      if (sameRect(lastRect.current, next)) return;
      lastRect.current = next;
      void invoke("preview_set_bounds", { bounds: next }).catch(
        () => undefined,
      );
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [ui.open, hidden]);

  // Url, title and loading changes from the backend, plus a slow poll for
  // in-page (history API) navigations that raise no load event.
  useEffect(() => {
    if (!ui.open) return;
    let stop = false;
    const off = listen<PreviewPageState>("preview-state", (event) => {
      if (!stop) setPreviewPage(event.payload);
    });
    const stopPoll = startVisibleInterval(() => {
      if (!created.current) return;
      invoke<PreviewPageState>("preview_state")
        .then((state) => !stop && setPreviewPage(state))
        .catch(() => undefined);
      // Child webview focus blurs the main one; visibility is the gate.
    }, 1500, { requireFocus: false });
    return () => {
      stop = true;
      stopPoll();
      void off.then((fn) => fn());
    };
  }, [ui.open]);

  useEffect(() => {
    if (!editing) setAddress(page.url || ui.url);
  }, [page.url, ui.url, editing]);

  if (!ui.open) return null;

  const go = (command: string, args?: Record<string, unknown>) =>
    void invoke(command, args).catch((reason) => setError(String(reason)));

  const startResize = (event: React.PointerEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    const max = Math.max(MIN_WIDTH, window.innerWidth - 360);
    const move = (e: PointerEvent) =>
      setWidth(
        Math.min(max, Math.max(MIN_WIDTH, startWidth + (startX - e.clientX))),
      );
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      try {
        storeItem(WIDTH_KEY, String(Math.round(width)));
      } catch {
        // ignore
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <aside
      data-preview-dock=""
      aria-label="Preview"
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
        <IconButton
          label="Back"
          disabled={!page.canGoBack}
          onClick={() => go("preview_back")}
        >
          <ChevronLeft className="size-4" />
        </IconButton>
        <IconButton
          label="Forward"
          disabled={!page.canGoForward}
          onClick={() => go("preview_forward")}
        >
          <ChevronRight className="size-4" />
        </IconButton>
        <IconButton label="Reload" onClick={() => go("preview_reload")}>
          <RefreshCw className="size-4" />
        </IconButton>
        <input
          value={address}
          spellCheck={false}
          aria-label="Address"
          title={page.title || undefined}
          className="min-w-0 flex-1 rounded-md bg-content/5 px-2 py-1 text-xs text-content outline-none focus-visible:outline-2 focus-visible:outline-accent"
          onFocus={(event) => {
            setEditing(true);
            event.currentTarget.select();
          }}
          onBlur={() => setEditing(false)}
          onChange={(event) => setAddress(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setEditing(false);
              setAddress(page.url);
              event.currentTarget.blur();
            }
            if (event.key !== "Enter" || !address.trim()) return;
            setError(null);
            invoke<PreviewPageState>("preview_navigate", {
              url: address.trim(),
            })
              .then(setPreviewPage)
              .catch((reason) => setError(String(reason)));
            event.currentTarget.blur();
          }}
        />
        <IconButton
          label="Open in default browser"
          disabled={!/^https?:/i.test(page.url)}
          onClick={() => void openUrl(page.url).catch(() => undefined)}
        >
          <ExternalLink className="size-4" />
        </IconButton>
        <IconButton label="Close preview" onClick={dismissPreview}>
          <X className="size-4" />
        </IconButton>
      </div>
      {page.loading ? (
        <div className="h-0.5 w-full animate-pulse bg-accent" />
      ) : (
        <div className="h-0.5" />
      )}
      <div ref={bodyRef} className="relative min-h-0 flex-1">
        {error ? (
          <div className="p-3 text-xs text-red-400">{error}</div>
        ) : loadFailed ? (
          <div
            role="alert"
            data-preview-load-failed=""
            className="flex flex-col items-start gap-2 p-3 text-xs text-content/75"
          >
            <span>This page did not load.</span>
            <button
              type="button"
              className="rounded px-2 py-1 text-content/80 hover:bg-content/8"
              onClick={() => {
                watch.current = freshLoadWatch(ui.seq);
                setLoadFailed(false);
                appLog("preview.reload_clicked");
                go("preview_navigate", { url: page.url || ui.url });
              }}
            >
              Reload
            </button>
          </div>
        ) : null}
      </div>
    </aside>
  );
}

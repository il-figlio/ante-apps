import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/**
 * Frontend side of the app log (`<app data>/logs/ante-desktop.log`, JSON
 * lines). Fire-and-forget: it never throws, never awaits the backend, and
 * drops bursts. Pass ids, sizes, durations and states only: never prompt
 * text, file contents or credentials (the backend scrubs what looks like a
 * token, but that is a last resort, not a contract).
 */

export type LogFields = Record<string, string | number | boolean | null | undefined>;

const WINDOW_MS = 10_000;
const MAX_PER_WINDOW = 30;
let bootLogged = false;
const buckets = new Map<string, { start: number; count: number; dropped: number }>();

/** Test seam: replaces the backend call. */
let sink: ((event: string, fields: LogFields) => void) | null = null;
export function setAppLogSink(next: typeof sink) {
  sink = next;
  buckets.clear();
  bootLogged = false;
}

function enabled(): boolean {
  if (sink) return true;
  try {
    return typeof isTauri === "function" && isTauri();
  } catch {
    return false;
  }
}

function allow(event: string, now: number): boolean {
  if (buckets.size > 200) buckets.clear();
  const bucket = buckets.get(event);
  if (!bucket || now - bucket.start >= WINDOW_MS) {
    const dropped = bucket?.dropped ?? 0;
    buckets.set(event, { start: now, count: 1, dropped: 0 });
    if (dropped > 0) emit("log.suppressed", { key: `ui:${event}`, dropped });
    return true;
  }
  if (bucket.count >= MAX_PER_WINDOW) {
    bucket.dropped += 1;
    return false;
  }
  bucket.count += 1;
  return true;
}

function emit(event: string, fields: LogFields) {
  if (sink) {
    sink(event, fields);
    return;
  }
  try {
    void invoke("app_log", { event, fields }).catch(() => undefined);
  } catch {
    // logging must never break the app
  }
}

/** Writes one structured line. `event` is `[a-z][a-z0-9._-]*`, e.g. `turn.start`. */
export function appLog(event: string, fields: LogFields = {}): void {
  if (!enabled()) return;
  if (!allow(event, Date.now())) return;
  emit(event, fields);
}

/** Runs `work`, logging `event` (with `ms`, `ok`) when it took at least `slowMs` or failed. */
export async function timed<T>(
  event: string,
  fields: LogFields,
  work: () => Promise<T>,
  slowMs = 1000,
): Promise<T> {
  const started = performance.now();
  try {
    const result = await work();
    const ms = Math.round(performance.now() - started);
    if (ms >= slowMs) appLog(event, { ...fields, ms, ok: true });
    return result;
  } catch (error) {
    appLog(event, {
      ...fields,
      ms: Math.round(performance.now() - started),
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

let started = false;

/**
 * Once per window: answers the backend's watchdog ping (so a blocked main
 * thread or a busy page leaves a `watchdog.*` line) and logs uncaught errors
 * and long main-thread tasks. Safe to call more than once.
 */
export function startAppLog(): () => void {
  if (started || !enabled() || sink) return () => undefined;
  started = true;
  const cleanups: Array<() => void> = [];
  try {
    void listen<number>("app-log-ping", (event) => {
      void invoke("app_log_pong", { seq: event.payload }).catch(() => undefined);
    }).then((off) => cleanups.push(off));
  } catch {
    // no event bridge
  }
  const onError = (event: ErrorEvent) =>
    appLog("ui.error", {
      message: event.message,
      source: event.filename ? `${event.filename}:${event.lineno}` : undefined,
    });
  const onRejection = (event: PromiseRejectionEvent) =>
    appLog("ui.unhandled_rejection", {
      message:
        event.reason instanceof Error
          ? event.reason.message
          : String(event.reason),
    });
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  cleanups.push(() => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  });
  // Long main-thread tasks (a render storm, a heavy parse) show up here even
  // when the webview still answers the watchdog.
  try {
    if (
      typeof PerformanceObserver !== "undefined" &&
      PerformanceObserver.supportedEntryTypes?.includes("longtask")
    ) {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.duration >= 500)
            appLog("ui.long_task", { ms: Math.round(entry.duration) });
        }
      });
      observer.observe({ entryTypes: ["longtask"] });
      cleanups.push(() => observer.disconnect());
    }
  } catch {
    // unsupported
  }
  return () => {
    started = false;
    cleanups.splice(0).forEach((fn) => fn());
  };
}

/**
 * Once per launch: `boot.ui_ready` with `ms` since navigation start
 * (`performance.now()` is measured from `timeOrigin`) and `workspace_ms`, the
 * time `loadBootWorkspace()` took. Later calls are ignored. Process-relative
 * time is the gap to the backend's `app.start` line; see scripts/perf/startup.md.
 */
export function logBootUiReady(workspaceMs: number, now: number = performance.now()): void {
  if (bootLogged) return;
  bootLogged = true;
  appLog("boot.ui_ready", {
    ms: Math.round(now),
    workspace_ms: Math.round(workspaceMs),
  });
}

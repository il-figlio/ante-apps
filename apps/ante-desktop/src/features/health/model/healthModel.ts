/**
 * Pure model for the health indicator: a `health_snapshot` from Rust plus the
 * webview-side engine states become one summary. No IO, no clock reads.
 */

export type ServiceHealthState =
  | "starting"
  | "running"
  | "unhealthy"
  | "restarting"
  | "exhausted"
  | "exited";

export interface ServiceHealth {
  pluginId: string;
  serviceId: string;
  project: string | null;
  state: ServiceHealthState;
  missedPolls: number;
  error: string | null;
}

export interface HealthSnapshot {
  at: number;
  services: ServiceHealth[];
  markets: { pausedForSecs: number | null; strikes: number };
  watchdog: { unresponsiveMs: number; lastFreezeRecoveryAt: number | null };
}

/** Ante engine state of one active session, from the harness status rows. */
export type EngineState = "connected" | "reconnecting" | "exhausted";

export interface EngineSession {
  sessionId: string;
  title?: string;
  state: EngineState;
}

/** Below this the watchdog's own probe jitter is not worth showing. */
export const UNRESPONSIVE_NOTICE_MS = 10_000;

export type HealthLevel = "ok" | "warning" | "error";

export type HealthAction =
  | { kind: "retry-service"; pluginId: string; serviceId: string; project: string | null }
  | { kind: "open-plugin-logs"; pluginId: string }
  | { kind: "open-app-log" }
  | { kind: "export-diagnostics" };

export interface HealthProblem {
  id: string;
  /** "info" is listed in the popover but never colors the indicator. */
  severity: "info" | "warning" | "error";
  title: string;
  detail?: string;
  /** Safe to share, unlike id, title and detail. */
  logPreview?: string;
  actions: HealthAction[];
}

export interface HealthSummary {
  level: HealthLevel;
  /** Short text for the indicator; empty when everything is fine. */
  label: string;
  problems: HealthProblem[];
}

/**
 * Maps the keyed `harness-reconnect` status text (and its clearing "") plus the
 * turn error the Ante provider throws when restarts run out.
 */
export function engineStateFromStatus(text: string | null | undefined): EngineState {
  const value = (text ?? "").trim();
  if (!value) return "connected";
  if (/could not be restarted/i.test(value)) return "exhausted";
  if (/reconnecting|restarting it/i.test(value)) return "reconnecting";
  return "connected";
}

const SEVERITY_RANK = { info: 0, warning: 1, error: 2 } as const;

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function serviceName(s: ServiceHealth): string {
  return `${s.pluginId} / ${s.serviceId}`;
}

// Only fixed event labels and validated counters/timestamps. Never include
// free-form log lines, errors, names, paths or session identifiers.
function metric(value: number): string {
  return Number.isSafeInteger(value) && value >= 0 ? String(value) : "unknown";
}

function serviceProblem(s: ServiceHealth): HealthProblem | null {
  const key = `service:${s.pluginId}:${s.serviceId}:${s.project ?? ""}`;
  const logs: HealthAction = { kind: "open-plugin-logs", pluginId: s.pluginId };
  const retry: HealthAction = {
    kind: "retry-service",
    pluginId: s.pluginId,
    serviceId: s.serviceId,
    project: s.project,
  };
  const preview = () => `Plugin service: ${s.state}\nMissed checks: ${metric(s.missedPolls)}`;
  switch (s.state) {
    case "starting":
    case "running":
      return null;
    case "unhealthy":
      return {
        id: key,
        logPreview: preview(),
        severity: "warning",
        title: `${serviceName(s)} is not answering`,
        detail: `${plural(s.missedPolls, "missed check")}; it restarts after three.`,
        actions: [retry, logs],
      };
    case "restarting":
      return {
        id: key,
        logPreview: preview(),
        severity: "warning",
        title: `${serviceName(s)} stopped and is restarting`,
        detail: s.error ?? undefined,
        actions: [logs],
      };
    case "exhausted":
      return {
        id: key,
        logPreview: preview(),
        severity: "error",
        title: `${serviceName(s)} keeps stopping`,
        detail: s.error ?? "Automatic restarts are used up.",
        actions: [retry, logs],
      };
    case "exited":
      return {
        id: key,
        logPreview: preview(),
        severity: "error",
        title: `${serviceName(s)} did not start`,
        detail: s.error ?? undefined,
        actions: [retry, logs],
      };
    default:
      return null;
  }
}

/** Seconds to a short "42 s" / "3 min" phrase. */
export function formatSeconds(secs: number): string {
  if (secs < 90) return `${Math.max(1, Math.round(secs))} s`;
  return `${Math.round(secs / 60)} min`;
}

export function summarizeHealth(
  snapshot: HealthSnapshot | null,
  engine: readonly EngineSession[] = [],
): HealthSummary {
  const problems: HealthProblem[] = [];

  for (const session of engine) {
    const who = session.title ? ` in "${session.title}"` : "";
    if (session.state === "reconnecting") {
      problems.push({
        id: `engine:${session.sessionId}`,
        severity: "warning",
        title: `Ante stopped${who} and is reconnecting`,
        actions: [],
      });
    } else if (session.state === "exhausted") {
      problems.push({
        id: `engine:${session.sessionId}`,
        severity: "error",
        logPreview: "Ante engine: automatic restarts exhausted",
        title: `Ante could not be restarted${who}`,
        detail: "Automatic restarts are used up. Send a new message to try again.",
        actions: [{ kind: "open-app-log" }, { kind: "export-diagnostics" }],
      });
    }
  }

  if (snapshot) {
    for (const service of snapshot.services) {
      const problem = serviceProblem(service);
      if (problem) problems.push(problem);
    }
    const paused = snapshot.markets.pausedForSecs;
    if (paused !== null && paused > 0) {
      problems.push({
        id: "markets:rate-limit",
        severity: "warning",
        title: "Markets data is paused",
        detail: `The data provider asked us to slow down; resuming in about ${formatSeconds(paused)}.`,
        actions: [],
      });
    }
    if (snapshot.watchdog.unresponsiveMs >= UNRESPONSIVE_NOTICE_MS) {
      problems.push({
        id: "watchdog:unresponsive",
        severity: "error",
        logPreview: `Watchdog: app unresponsive\nDuration (ms): ${metric(snapshot.watchdog.unresponsiveMs)}`,
        title: "The app is not responding",
        detail: `Unresponsive for ${formatSeconds(snapshot.watchdog.unresponsiveMs / 1000)}.`,
        actions: [{ kind: "open-app-log" }, { kind: "export-diagnostics" }],
      });
    }
    if (snapshot.watchdog.lastFreezeRecoveryAt !== null) {
      problems.push({
        id: "watchdog:freeze-recovery",
        severity: "info",
        logPreview: `Watchdog: freeze recovery\nRelaunch (Unix ms): ${metric(snapshot.watchdog.lastFreezeRecoveryAt)}`,
        title: "The app relaunched itself after a freeze",
        detail: `At ${new Date(snapshot.watchdog.lastFreezeRecoveryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`,
        actions: [{ kind: "open-app-log" }, { kind: "export-diagnostics" }],
      });
    }
  }

  problems.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);

  const real = problems.filter((p) => p.severity !== "info");
  const level: HealthLevel = real.some((p) => p.severity === "error")
    ? "error"
    : real.length > 0
      ? "warning"
      : "ok";
  const label =
    real.length === 0
      ? ""
      : real.length === 1
        ? level === "error"
          ? "1 problem"
          : "1 issue"
        : `${real.length} ${level === "error" ? "problems" : "issues"}`;
  return { level, label, problems };
}

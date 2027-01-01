import { invoke } from "@tauri-apps/api/core";
import { coinLabel } from "./tickers";

/**
 * Markets alerts (H-2). Rules live in `<app data>/markets-alerts.json`, owned
 * by Rust (`markets_alerts.rs`): the view edits definitions, the Rust
 * scheduler evaluates them every 5 minutes through the markets bridge and
 * owns `armed` / `lastFiredAt` / `lastCheckedAt` / `lastError`. No market
 * number is stored.
 */
export const ALERT_KINDS = [
  "priceAbove",
  "priceBelow",
  "change24h",
  "funding",
  "liqDistance",
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

export type AlertRule = {
  id: string;
  kind: AlertKind;
  coin?: string;
  address?: string;
  /** USD for price rules; percent for change, funding (% APR) and liquidation distance. */
  threshold: number;
  enabled: boolean;
  armed: boolean;
  lastFiredAt: number | null;
  lastCheckedAt: number | null;
  lastError: string | null;
};

export type AlertsFile = {
  schemaVersion: number;
  rules: AlertRule[];
  alertsPaused: boolean;
  /** Opt-in: alerts are checked in the background only while this is on. */
  backgroundEnabled: boolean;
};

export type AlertOutcome =
  | "disabled"
  | "unavailable"
  | "fired"
  | "armed"
  | "waiting"
  | "rearmed";
export type RuleReport = { id: string; outcome: AlertOutcome; error: string | null };

export const KIND_LABELS: Record<AlertKind, string> = {
  priceAbove: "Price above",
  priceBelow: "Price below",
  change24h: "24h change beyond ±",
  funding: "Funding beyond ± (APR)",
  liqDistance: "Liquidation distance below",
};

export const KIND_UNITS: Record<AlertKind, string> = {
  priceAbove: "USD",
  priceBelow: "USD",
  change24h: "%",
  funding: "% APR",
  liqDistance: "%",
};

const COIN = /^[A-Za-z0-9@:._-]{1,32}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** Hourly funding rate (as the list shows it) → percent APR, as the engine compares. */
export const fundingAprPct = (hourly: number): number => hourly * 24 * 365 * 100;

export type AlertDraft = {
  kind: AlertKind;
  coin: string;
  address: string;
  threshold: string;
  enabled: boolean;
};

export const emptyDraft = (coin = ""): AlertDraft => ({
  kind: "priceAbove",
  coin,
  address: "",
  threshold: "",
  enabled: true,
});

export const draftOf = (rule: AlertRule): AlertDraft => ({
  kind: rule.kind,
  coin: rule.coin ?? "",
  address: rule.address ?? "",
  threshold: String(rule.threshold),
  enabled: rule.enabled,
});

/** Validates a form draft; mirrors `validate_rule` in Rust. */
export function ruleFromDraft(
  draft: AlertDraft,
  id: string,
): { rule: AlertRule } | { error: string } {
  const threshold = Number(draft.threshold.trim());
  if (!draft.threshold.trim() || !Number.isFinite(threshold) || threshold <= 0) {
    return { error: "Enter a positive threshold." };
  }
  // Hyperliquid names are case-sensitive (kPEPE), so the coin is kept as typed.
  const coin = draft.coin.trim();
  const base = {
    id,
    kind: draft.kind,
    threshold,
    enabled: draft.enabled,
    armed: true,
    lastFiredAt: null,
    lastCheckedAt: null,
    lastError: null,
  };
  if (draft.kind === "liqDistance") {
    const address = draft.address.trim();
    if (!ADDRESS.test(address)) return { error: "Enter a 0x… public address (40 hex characters)." };
    if (coin && !COIN.test(coin)) return { error: "The market name is not valid." };
    if (threshold > 100) return { error: "A liquidation distance is at most 100 %." };
    return { rule: { ...base, address, ...(coin ? { coin } : {}) } };
  }
  if (!COIN.test(coin)) return { error: "Enter a market, e.g. BTC." };
  return { rule: { ...base, coin } };
}

export function newAlertId(): string {
  const random =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `a${Date.now().toString(36)}${random}`;
}

const shortAddress = (address: string) =>
  address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;

/** The rule as user-visible text. The market is shown by `coinLabel` (`TSLA`, never `xyz:TSLA`); `rule.coin` itself is untouched. */
export function describeRule(rule: AlertRule): string {
  const coin = rule.coin ? coinLabel(rule.coin) : "";
  const value = rule.threshold.toLocaleString("en-US", { maximumFractionDigits: 8 });
  switch (rule.kind) {
    case "priceAbove":
      return `${coin} above ${value}`;
    case "priceBelow":
      return `${coin} below ${value}`;
    case "change24h":
      return `${coin} 24h change beyond ±${value} %`;
    case "funding":
      return `${coin} funding beyond ±${value} % APR`;
    case "liqDistance":
      return `${shortAddress(rule.address ?? "")}${coin ? ` ${coin}` : ""} within ${value} % of liquidation`;
  }
}

/** Where the rule stands, in words (no market numbers). */
export function ruleState(rule: AlertRule): string {
  if (!rule.enabled) return "Off";
  if (rule.lastError) return "Unavailable";
  if (rule.lastCheckedAt === null) return "Not checked yet";
  return rule.armed ? "Armed" : "Fired — re-arms after it clears";
}

function isRule(value: unknown): value is AlertRule {
  const rule = value as AlertRule;
  return (
    typeof rule === "object" &&
    rule !== null &&
    typeof rule.id === "string" &&
    (ALERT_KINDS as readonly string[]).includes(rule.kind) &&
    typeof rule.threshold === "number"
  );
}

function normalize(file: unknown): AlertsFile {
  const root = file as { schemaVersion?: unknown; rules?: unknown; alertsPaused?: unknown; backgroundEnabled?: unknown };
  const rules = Array.isArray(root?.rules) ? root.rules.filter(isRule) : [];
  return {
    schemaVersion: typeof root?.schemaVersion === "number" ? root.schemaVersion : 1,
    alertsPaused: root?.alertsPaused === true,
    backgroundEnabled: root?.backgroundEnabled === true,
    rules: rules.map((rule) => ({
      ...rule,
      enabled: rule.enabled !== false,
      armed: rule.armed !== false,
      lastFiredAt: rule.lastFiredAt ?? null,
      lastCheckedAt: rule.lastCheckedAt ?? null,
      lastError: rule.lastError ?? null,
    })),
  };
}

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error ?? "Alerts are unavailable.");

export async function loadAlerts(): Promise<AlertsFile> {
  try {
    return normalize(await invoke("markets_alerts_load"));
  } catch (error) {
    throw new Error(message(error));
  }
}

/** Sent when the rules or their switches changed, in any window or from the menu bar. */
export const ALERTS_CHANGED_EVENT = "ante-markets-alerts-changed";

/** Mirrors `RuleChange` in Rust, which applies it to the rules stored now. */
export type AlertChange =
  | { kind: "add" | "edit"; rule: AlertRule }
  | { kind: "enable"; id: string; enabled: boolean }
  | { kind: "remove"; id: string };

export async function changeAlerts(change: AlertChange): Promise<AlertsFile> {
  try {
    return normalize(await invoke("markets_alerts_change", { change }));
  } catch (error) {
    throw new Error(message(error));
  }
}

/** Turn background checking on (the explicit opt-in) or off (the stop control). */
export async function setAlertsBackground(enabled: boolean): Promise<AlertsFile> {
  try {
    return normalize(await invoke("markets_alerts_set_background", { enabled }));
  } catch (error) {
    throw new Error(message(error));
  }
}

export type AlertsBackgroundStatus = {
  backgroundEnabled: boolean;
  paused: boolean;
  running: boolean;
  lastRunSecsAgo: number | null;
  intervalSecs: number;
  available: boolean;
};

export async function alertsBackgroundStatus(): Promise<AlertsBackgroundStatus | null> {
  try {
    return await invoke<AlertsBackgroundStatus>("markets_alerts_status");
  } catch {
    return null;
  }
}

/** The status line next to the background switch. */
export function backgroundStatusText(status: AlertsBackgroundStatus | null, enabled: boolean): string {
  if (!enabled) return "Background checks are off. Alerts are checked only when you press Test alerts now.";
  if (status && !status.available) return "Background checks are on but wait for the Markets extension.";
  if (status?.paused) return "Background checks are on but paused.";
  const every = Math.round((status?.intervalSecs ?? 300) / 60);
  const last = status?.running
    ? "checking now"
    : status?.lastRunSecsAgo != null
      ? `last checked ${Math.max(1, Math.round(status.lastRunSecsAgo / 60))} min ago`
      : "not checked yet this session";
  return `Checking in the background every ${every} min; ${last}.`;
}

/** Pause or resume every alert (the menu bar's Pause alerts does the same). */
export async function setAlertsPaused(paused: boolean): Promise<AlertsFile> {
  try {
    return normalize(await invoke("markets_alerts_set_paused", { paused }));
  } catch (error) {
    throw new Error(message(error));
  }
}

export async function testAlerts(): Promise<RuleReport[]> {
  try {
    const reports = await invoke<RuleReport[]>("markets_alerts_test");
    return Array.isArray(reports) ? reports : [];
  } catch (error) {
    throw new Error(message(error));
  }
}

/** Where a clicked alert notification asks Markets to open. */
export type AlertOpenTarget = { coin: string | null; address: string | null };

export async function takeAlertOpen(): Promise<AlertOpenTarget | null> {
  try {
    const target = await invoke<AlertOpenTarget | null>("markets_alerts_take_open");
    if (!target || (typeof target.coin !== "string" && typeof target.address !== "string")) {
      return null;
    }
    return {
      coin: typeof target.coin === "string" && COIN.test(target.coin) ? target.coin : null,
      address:
        typeof target.address === "string" && ADDRESS.test(target.address) ? target.address : null,
    };
  } catch {
    return null;
  }
}

export const MARKETS_ALERT_OPEN_EVENT = "ante-desktop:markets-alert-open";

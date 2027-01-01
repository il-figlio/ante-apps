import { CANDLE_INTERVALS, isCoin, type CandleInterval, type DetailSection } from "./marketsFeeds";

export const WIDGET_KINDS = ["chart", "book", "trades", "stats"] as const;
export type WidgetKind = (typeof WIDGET_KINDS)[number];
export const WIDGET_LABELS: Record<WidgetKind, string> = {
  chart: "Chart",
  book: "Order book",
  trades: "Trades",
  stats: "Stats",
};

export type Widget = { id: string; kind: WidgetKind; size: "half" | "full" };
export type Dashboard = {
  id: string;
  name: string;
  coin: string;
  interval: CandleInterval;
  widgets: Widget[];
};

export const MAX_DASHBOARDS = 12;
export const MAX_WIDGETS = 8;
const MAX_NAME = 60;

let counter = 0;
export const newId = (prefix: string): string =>
  `${prefix}-${Date.now().toString(36)}-${(counter++).toString(36)}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function newDashboard(name: string, coin = "BTC"): Dashboard {
  return {
    id: newId("dash"),
    name: name.trim().slice(0, MAX_NAME) || "Dashboard",
    coin,
    interval: "1h",
    widgets: [
      { id: newId("w"), kind: "chart", size: "full" },
      { id: newId("w"), kind: "book", size: "half" },
      { id: newId("w"), kind: "trades", size: "half" },
      { id: newId("w"), kind: "stats", size: "full" },
    ],
  };
}

/** The server sections a layout needs, so one poll covers every widget. */
export function sectionsFor(widgets: readonly Widget[]): DetailSection[] {
  const sections = new Set<DetailSection>();
  for (const widget of widgets) {
    if (widget.kind === "chart") sections.add("candles");
    if (widget.kind === "book") sections.add("book");
    if (widget.kind === "trades") sections.add("trades");
    if (widget.kind === "stats") {
      sections.add("stats");
      sections.add("funding");
    }
  }
  return [...sections];
}

function parseWidget(raw: unknown): Widget | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id) return null;
  if (!WIDGET_KINDS.includes(raw.kind as WidgetKind)) return null;
  return { id: raw.id, kind: raw.kind as WidgetKind, size: raw.size === "half" ? "half" : "full" };
}

export function parseDashboard(raw: unknown): Dashboard | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id) return null;
  if (typeof raw.name !== "string" || !isCoin(raw.coin)) return null;
  if (!Array.isArray(raw.widgets)) return null;
  const widgets = raw.widgets.flatMap((w) => parseWidget(w) ?? []).slice(0, MAX_WIDGETS);
  const interval = CANDLE_INTERVALS.includes(raw.interval as CandleInterval)
    ? (raw.interval as CandleInterval)
    : "1h";
  return { id: raw.id, name: raw.name.slice(0, MAX_NAME), coin: raw.coin, interval, widgets };
}

export function addWidget(dashboard: Dashboard, kind: WidgetKind): Dashboard {
  if (dashboard.widgets.length >= MAX_WIDGETS) return dashboard;
  return {
    ...dashboard,
    widgets: [
      ...dashboard.widgets,
      { id: newId("w"), kind, size: kind === "book" || kind === "trades" ? "half" : "full" },
    ],
  };
}

export const removeWidget = (dashboard: Dashboard, id: string): Dashboard => ({
  ...dashboard,
  widgets: dashboard.widgets.filter((w) => w.id !== id),
});

export function moveWidget(dashboard: Dashboard, id: string, delta: -1 | 1): Dashboard {
  const from = dashboard.widgets.findIndex((w) => w.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= dashboard.widgets.length) return dashboard;
  const widgets = [...dashboard.widgets];
  [widgets[from], widgets[to]] = [widgets[to], widgets[from]];
  return { ...dashboard, widgets };
}

export const resizeWidget = (dashboard: Dashboard, id: string): Dashboard => ({
  ...dashboard,
  widgets: dashboard.widgets.map((w) =>
    w.id === id ? { ...w, size: w.size === "half" ? "full" : "half" } : w,
  ),
});

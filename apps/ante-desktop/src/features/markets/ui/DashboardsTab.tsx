import { askFirst } from "../../../platform/tauri/askFirst";
import { useEffect, useMemo, useState } from "react";
import { Plus, Trash2 } from "../../../shared/ui/icons";
import {
  MAX_DASHBOARDS,
  MAX_WIDGETS,
  WIDGET_KINDS,
  WIDGET_LABELS,
  addWidget,
  moveWidget,
  newDashboard,
  removeWidget,
  resizeWidget,
  sectionsFor,
  type Dashboard,
  type Widget,
} from "../model/dashboards";
import { updatedLabel } from "../model/liveFeed";
import { CANDLE_INTERVALS, isCoin, type CandleInterval, type MarketDetail } from "../model/marketsFeeds";
import { loadDashboards, saveDashboards, subscribeDashboards } from "../model/marketsStore";
import { IntervalPicker, useMarketDetail } from "./MarketDetailPanel";
import { coinLabel } from "../model/tickers";
import { BookView, CandleChart, Panel, SectionBody, StatsView, TickerName, TradesView, Unavailable } from "./widgets";

const BUTTON =
  "rounded-md border border-content/15 px-2 py-1 text-[12px] text-content/80 hover:border-content/30 hover:bg-content/10 disabled:cursor-default disabled:opacity-40";

export function DashboardsTab({ cwd, watchlist }: { cwd: string; watchlist: readonly string[] }) {
  const [load, setLoad] = useState(() => loadDashboards(cwd));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Layouts belong to the project: switching projects loads that project's set.
  useEffect(() => {
    setLoad(loadDashboards(cwd));
    setSelectedId(null);
    setSaveError(null);
    return subscribeDashboards(cwd, () => setLoad(loadDashboards(cwd)));
  }, [cwd]);

  const dashboards = load.status === "ok" ? load.dashboards : [];
  const selected = dashboards.find((d) => d.id === selectedId) ?? dashboards[0] ?? null;

  const commit = (change: (stored: Dashboard[]) => Dashboard[]) => {
    const stored = loadDashboards(cwd);
    if (stored.status === "error") {
      setLoad(stored);
      return;
    }
    const next = change(stored.dashboards);
    const result = saveDashboards(cwd, next);
    setSaveError(result.ok ? null : result.error);
    if (result.ok) setLoad({ status: "ok", dashboards: next });
  };
  const update = (id: string, change: (dashboard: Dashboard) => Dashboard) =>
    commit((stored) => stored.map((d) => (d.id === id ? change(d) : d)));
  const discard = async () => {
    if (!(await askFirst("Discard the saved dashboards of this project? They cannot be read as they are. This can’t be undone.", "Discard"))) return;
    // Another window may have discarded them and made new ones.
    if (loadDashboards(cwd).status === "error") saveDashboards(cwd, []);
    setLoad(loadDashboards(cwd));
  };

  if (!cwd) {
    return <Empty>Open a project to save dashboards. Layouts are saved per project.</Empty>;
  }
  if (load.status === "error") {
    return (
      <div className="p-4">
        <Unavailable message={load.error} />
        <button type="button" className={`${BUTTON} mt-3`} onClick={() => void discard()}>
          Discard saved dashboards for this project
        </button>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex w-56 shrink-0 flex-col gap-1 border-r border-stroke p-3">
        <button
          type="button"
          disabled={dashboards.length >= MAX_DASHBOARDS}
          className={`${BUTTON} inline-flex items-center justify-center gap-1.5`}
          onClick={() => {
            commit((stored) => {
              if (stored.length >= MAX_DASHBOARDS) return stored;
              const dashboard = newDashboard(`Dashboard ${stored.length + 1}`, watchlist[0] ?? "BTC");
              setSelectedId(dashboard.id);
              return [...stored, dashboard];
            });
          }}
        >
          <Plus className="size-3.5" strokeWidth={1.75} /> New dashboard
        </button>
        {dashboards.map((dashboard) => (
          <button
            key={dashboard.id}
            type="button"
            aria-current={selected?.id === dashboard.id}
            onClick={() => setSelectedId(dashboard.id)}
            className={`truncate rounded-md px-2 py-1.5 text-left text-[12px] ${
              selected?.id === dashboard.id ? "bg-content/15 text-content" : "text-content/60 hover:bg-content/10"
            }`}
          >
            {dashboard.name}
          </button>
        ))}
      </div>
      <div className="flex min-w-0 flex-1 flex-col overflow-y-auto">
        {saveError ? (
          <div className="border-b border-stroke p-3">
            <Unavailable message={saveError} />
          </div>
        ) : null}
        {selected ? (
          <DashboardEditor
            key={selected.id}
            dashboard={selected}
            watchlist={watchlist}
            onChange={(change) => update(selected.id, change)}
            onDelete={async () => {
              if (!(await askFirst(`Delete the dashboard “${selected.name}”? This can’t be undone.`))) return;
              commit((stored) => stored.filter((d) => d.id !== selected.id));
              setSelectedId(null);
            }}
          />
        ) : (
          <Empty>Create a dashboard to arrange a chart, order book, trades and stats for one market.</Empty>
        )}
      </div>
    </div>
  );
}

function Empty({ children }: { children: string }) {
  return <div className="flex flex-1 items-center justify-center p-6 text-center text-[12px] text-content/45">{children}</div>;
}

function DashboardEditor({
  dashboard,
  watchlist,
  onChange,
  onDelete,
}: {
  dashboard: Dashboard;
  watchlist: readonly string[];
  onChange: (change: (stored: Dashboard) => Dashboard) => void;
  onDelete: () => void;
}) {
  // What is being typed. Null: the field shows what is saved.
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [typedCoin, setTypedCoin] = useState<string | null>(null);
  const coinDraft = typedCoin ?? dashboard.coin;
  const sections = useMemo(() => sectionsFor(dashboard.widgets), [dashboard.widgets]);
  const { feed, now, retry } = useMarketDetail(dashboard.coin, dashboard.interval, sections, sections.length > 0);
  const coinValid = isCoin(coinDraft);
  const applyCoin = () => {
    if (!coinValid || typedCoin === null) return;
    if (typedCoin !== dashboard.coin) onChange((d) => ({ ...d, coin: typedCoin }));
    setTypedCoin(null);
  };
  return (
    <div className="flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-0.5 text-[12px] text-content/50">
          Name
          <input
            aria-label="Dashboard name"
            value={nameDraft ?? dashboard.name}
            maxLength={60}
            onChange={(event) => setNameDraft(event.target.value)}
            onBlur={() => {
              const name = nameDraft?.trim();
              if (name && name !== dashboard.name) onChange((d) => ({ ...d, name }));
              setNameDraft(null);
            }}
            className="h-7 w-48 rounded-md border border-content/15 bg-transparent px-2 text-[12px] text-content outline-none focus:border-content/30"
          />
        </label>
        <label className="flex flex-col gap-0.5 text-[12px] text-content/50">
          Market
          <input
            aria-label="Dashboard market"
            aria-invalid={!coinValid}
            list="markets-watchlist"
            value={coinDraft}
            onChange={(event) => setTypedCoin(event.target.value.trim())}
            onBlur={applyCoin}
            onKeyDown={(event) => event.key === "Enter" && applyCoin()}
            className={`h-7 w-28 rounded-md border bg-transparent px-2 text-[12px] text-content outline-none focus:border-content/30 ${
              coinValid ? "border-content/15" : "border-[#E7484E]/60"
            }`}
          />
          <datalist id="markets-watchlist">
            {watchlist.map((coin) => (
              <option key={coin} value={coin} label={coinLabel(coin)} />
            ))}
          </datalist>
          {coinValid && coinLabel(coinDraft) !== coinDraft ? (
            <TickerName coin={coinDraft} className="text-[11px] text-content/55" />
          ) : null}
        </label>
        <IntervalPicker
          value={dashboard.interval}
          onChange={(interval: CandleInterval) =>
            CANDLE_INTERVALS.includes(interval) && onChange((d) => ({ ...d, interval }))
          }
        />
        <div className="ml-auto flex items-center gap-1.5">
          {WIDGET_KINDS.map((kind) => (
            <button
              key={kind}
              type="button"
              disabled={dashboard.widgets.length >= MAX_WIDGETS}
              className={BUTTON}
              onClick={() => onChange((d) => addWidget(d, kind))}
            >
              + {WIDGET_LABELS[kind]}
            </button>
          ))}
          <button type="button" aria-label="Delete dashboard" className={BUTTON} onClick={onDelete}>
            <Trash2 className="size-3.5" strokeWidth={1.75} />
          </button>
        </div>
      </div>
      {!coinValid ? <div className="text-[11px] text-[#FF8C9C] [html.theme-light_&]:text-[#B02A33]">Use a market name such as BTC or dex:COIN.</div> : null}
      <div className="text-[11px] text-content/45">
        {feed.status === "ready" ? updatedLabel(feed.fetchedAt, now) : "Hyperliquid public data"}
      </div>
      {dashboard.widgets.length === 0 ? (
        <Empty>This dashboard has no widgets yet.</Empty>
      ) : feed.status === "unavailable" ? (
        <Panel title="Live feed">
          <Unavailable message={feed.error} onRetry={retry} />
        </Panel>
      ) : (
        <div className="grid grid-cols-2 gap-3">
          {dashboard.widgets.map((widget, index) => (
            <div key={widget.id} className={widget.size === "full" ? "col-span-2" : "col-span-2 md:col-span-1"}>
              <WidgetFrame
                widget={widget}
                first={index === 0}
                last={index === dashboard.widgets.length - 1}
                onMove={(delta) => onChange((d) => moveWidget(d, widget.id, delta))}
                onResize={() => onChange((d) => resizeWidget(d, widget.id))}
                onRemove={() => onChange((d) => removeWidget(d, widget.id))}
              >
                <WidgetBody
                  widget={widget}
                  detail={feed.status === "ready" ? feed.data : undefined}
                  loading={feed.status === "loading"}
                  onRetry={retry}
                />
              </WidgetFrame>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function WidgetFrame({
  widget,
  first,
  last,
  onMove,
  onResize,
  onRemove,
  children,
}: {
  widget: Widget;
  first: boolean;
  last: boolean;
  onMove: (delta: -1 | 1) => void;
  onResize: () => void;
  onRemove: () => void;
  children: React.ReactNode;
}) {
  const small = "rounded px-1 text-[11px] text-content/50 hover:bg-content/10 hover:text-content disabled:opacity-30";
  return (
    <Panel
      title={WIDGET_LABELS[widget.kind]}
      aside={
        <div className="flex gap-0.5">
          <button type="button" aria-label={`Move ${WIDGET_LABELS[widget.kind]} earlier`} disabled={first} className={small} onClick={() => onMove(-1)}>
            ↑
          </button>
          <button type="button" aria-label={`Move ${WIDGET_LABELS[widget.kind]} later`} disabled={last} className={small} onClick={() => onMove(1)}>
            ↓
          </button>
          <button type="button" aria-label={`Resize ${WIDGET_LABELS[widget.kind]}`} className={small} onClick={onResize}>
            {widget.size === "half" ? "Wide" : "Half"}
          </button>
          <button type="button" aria-label={`Remove ${WIDGET_LABELS[widget.kind]}`} className={small} onClick={onRemove}>
            ×
          </button>
        </div>
      }
    >
      {children}
    </Panel>
  );
}

function WidgetBody({
  widget,
  detail,
  loading,
  onRetry,
}: {
  widget: Widget;
  detail: MarketDetail | undefined;
  loading: boolean;
  onRetry: () => void;
}) {
  switch (widget.kind) {
    case "chart":
      return (
        <SectionBody section={detail?.candles} loading={loading} onRetry={onRetry}>
          {(data) => <CandleChart candles={data.candles} />}
        </SectionBody>
      );
    case "book":
      return (
        <SectionBody section={detail?.book} loading={loading} onRetry={onRetry}>
          {(book) => <BookView book={book} />}
        </SectionBody>
      );
    case "trades":
      return (
        <SectionBody section={detail?.trades} loading={loading} onRetry={onRetry}>
          {(trades) => <TradesView trades={trades} />}
        </SectionBody>
      );
    case "stats":
      return (
        <SectionBody section={detail?.stats} loading={loading} onRetry={onRetry}>
          {(stats) => <StatsView stats={stats} funding={detail?.funding} />}
        </SectionBody>
      );
  }
}

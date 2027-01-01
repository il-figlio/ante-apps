import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { ArrowLeft, ExternalLink, MoreHorizontal, Star } from "../../../shared/ui/icons";
import { DETAIL_REFRESH_MS, updatedLabel } from "../model/liveFeed";
import { loadMarketDetail } from "../model/marketsBridge";
import {
  CANDLE_INTERVALS,
  INTERVAL_MS,
  type Book,
  type Candle,
  type FundingSettlement,
  type CandleInterval,
  type DetailSection,
  type MarketDetail,
  type MarketStats,
  type Section,
  type Trade,
} from "../model/marketsFeeds";
import {
  BASELINE_APR,
  avatarLetter,
  clock,
  formatAmount,
  formatFundingApr,
  formatFundingRate,
  formatLeverage,
  formatPercent,
  formatPrice,
  formatSignedUsd,
  formatTickPrice,
  formatUsd,
  fundingDelta,
  hourMinute,
  hyperliquidUrl,
  signTone,
  tickDecimals,
} from "../model/marketsFormat";
import { coinLabel, hlTicker, tvSymbolFor } from "../model/tickers";
import { CHART_CANDLES, candleSummary } from "../model/priceChart";
import {
  FUNDING_WINDOWS,
  addToFlowLog,
  bookTable,
  bookTiles,
  flowByMinute,
  fundingTiles,
  fundingWindow,
  largeTradeThreshold,
  marketInsights,
  overviewTiles,
  settlementApr,
  snapshotStatus,
  tradeTiles,
  type FundingWindow,
  type Tile,
} from "./marketDetailModel";
import { PILL, PILL_BASE, TONE_BG, TONE_DEPTH, TONE_TEXT, TYPE, avatarClass } from "./marketsTokens";
import { PriceChart, type ChartMode } from "./PriceChart";
import { Loading, Pill, Unavailable } from "./widgets";
import { useLiveFeed } from "./useLiveFeed";

export const DETAIL_TABS = ["overview", "chart", "book", "trades", "funding"] as const;
export type DetailTab = (typeof DETAIL_TABS)[number];
export const DETAIL_TAB_LABELS: Record<DetailTab, string> = {
  overview: "Overview",
  chart: "Chart",
  book: "Book",
  trades: "Trades",
  funding: "Funding",
};

/** Segmented control (DESIGN_SYSTEM.md): selected is a filled pill, no underline. */
export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  render = (v) => v,
}: {
  label: string;
  options: readonly T[];
  value: T;
  onChange: (value: T) => void;
  render?: (value: T) => ReactNode;
}) {
  return (
    <div role="group" aria-label={label} className="flex gap-0.5">
      {options.map((option) => (
        <button
          key={option}
          type="button"
          aria-pressed={option === value}
          onClick={() => onChange(option)}
          className={`rounded-md px-2 py-0.5 text-[12px] tabular-nums ${
            option === value ? "bg-content/15 text-content" : "text-content/55 hover:bg-content/8 hover:text-content"
          }`}
        >
          {render(option)}
        </button>
      ))}
    </div>
  );
}

export function IntervalPicker({ value, onChange }: { value: CandleInterval; onChange: (interval: CandleInterval) => void }) {
  return <Segmented label="Candle interval" options={CANDLE_INTERVALS} value={value} onChange={onChange} />;
}

/** One live `hl_market` poll for a coin; each section shows its own feed state. */
export function useMarketDetail(
  coin: string,
  interval: CandleInterval,
  sections?: DetailSection[],
  enabled = true,
  candleCount?: number,
) {
  const sectionKey = sections ? [...sections].sort().join(",") : "all";
  const load = useCallback(
    () => {
      // Passed as a variable: `tradeCount`/`fundingHours` take effect once the
      // bridge forwards them (see the lane report); until then its defaults apply.
      const options = {
        interval,
        ...(sections ? { sections } : {}),
        ...(candleCount ? { candleCount } : {}),
        bookDepth: 10,
        tradeCount: 100,
        fundingHours: 168,
      };
      return loadMarketDetail(coin, options).then((data) => ({ data, fetchedAt: data.fetchedAt }));
    },
    // sectionKey stands in for the sections array identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [coin, interval, sectionKey, candleCount],
  );
  return useLiveFeed<MarketDetail>(load, `${coin}:${interval}:${sectionKey}:${candleCount ?? ""}`, DETAIL_REFRESH_MS, enabled);
}

const TAB_FEED: Record<DetailTab, { sections: DetailSection[]; interval?: CandleInterval; candles?: number }> = {
  overview: { sections: ["stats", "candles", "book", "trades"], interval: "1h", candles: 24 },
  chart: { sections: ["stats", "candles"], candles: CHART_CANDLES },
  book: { sections: ["stats", "book"] },
  trades: { sections: ["stats", "trades"] },
  funding: { sections: ["stats", "funding"] },
};

const ready = <T,>(section: Section<T> | undefined): T | null => (section?.status === "ready" ? section.data : null);

function SectionState<T>({
  section,
  loading,
  onRetry,
  children,
}: {
  section: Section<T> | undefined;
  loading: boolean;
  onRetry: () => void;
  children: (data: T) => ReactNode;
}) {
  if (loading || !section) return <Loading />;
  if (section.status === "unavailable") return <Unavailable message={section.error} onRetry={onRetry} />;
  if (section.status === "absent") return <Unavailable message="This feed was not requested." />;
  return <>{children(section.data)}</>;
}

/** Copyable stat tiles: click or ⌘C copies the raw value of the focused tile. */
function TileGrid({
  tiles,
  columns = 4,
  onCopy,
  onFocusTile,
}: {
  tiles: Tile[];
  columns?: 4 | 5;
  onCopy: (tile: Tile) => void;
  onFocusTile: (tile: Tile | null) => void;
}) {
  return (
    <div className={`grid gap-2 ${columns === 5 ? "grid-cols-2 sm:grid-cols-3 lg:grid-cols-5" : "grid-cols-2 lg:grid-cols-4"}`} data-tiles>
      {tiles.map((t) => (
        <button
          key={t.id}
          type="button"
          data-tile={t.id}
          disabled={t.raw === null}
          title={t.raw === null ? undefined : `Copy ${t.label.toLowerCase()}`}
          onClick={() => onCopy(t)}
          onFocus={() => onFocusTile(t)}
          onBlur={() => onFocusTile(null)}
          className="flex min-w-0 flex-col items-start gap-0.5 rounded-lg bg-content/[0.05] px-3 py-2.5 text-left outline-none hover:bg-content/[0.08] focus-visible:ring-1 focus-visible:ring-content/30 disabled:cursor-default"
        >
          <span className={TYPE.label}>{t.label}</span>
          <span className="flex min-w-0 max-w-full items-baseline gap-1.5">
            <span className={`truncate ${TYPE.tileValue} ${t.tone ? TONE_TEXT[t.tone] : "text-content"}`}>{t.value}</span>
            {t.denominator ? <span className="text-[13px] text-content/45">{t.denominator}</span> : null}
            {t.delta ? <span className={`${PILL_BASE} ${PILL[t.delta.tone]} shrink-0`}>{t.delta.text}</span> : null}
          </span>
          {t.detail ? <span className="max-w-full truncate text-[11px] text-content/45">{t.detail}</span> : null}
        </button>
      ))}
    </div>
  );
}

function Block({ title, summary, aside, children }: { title: string; summary?: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <header className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-2">
          <h3 className={TYPE.sectionTitle}>{title}</h3>
          {summary ? <span className="truncate text-[12px] text-content/45">{summary}</span> : null}
        </div>
        {aside}
      </header>
      {children}
    </section>
  );
}

export function MarketDetailPanel({
  coin,
  watched,
  onToggleWatch,
  tab = "overview",
  onTab,
  onBack,
  onOpenMenu,
  onCopy,
  onOpenUrl,
  listRow = null,
  cwd = "",
  tvOverride,
}: {
  coin: string;
  watched: boolean;
  onToggleWatch: () => void;
  tab?: DetailTab;
  onTab?: (tab: DetailTab) => void;
  onBack?: () => void;
  /** Opens the row action menu anchored at an element. */
  onOpenMenu?: (anchor: HTMLElement) => void;
  onCopy?: (text: string, what: string) => void;
  onOpenUrl?: (url: string) => void;
  /** The coin's list row, for the header while the detail loads. */
  listRow?: Pick<MarketStats, "price" | "change24h" | "maxLeverage"> | null;
  /** The project the chart's indicator settings belong to. */
  cwd?: string;
  /** The user's TradingView symbol for this market, when set. */
  tvOverride?: string;
}) {
  const ticker = hlTicker(coin, tvOverride);
  const label = coinLabel(coin);
  const [interval, setIntervalValue] = useState<CandleInterval>("1h");
  const [mode, setMode] = useState<ChartMode>("candles");
  const [fundingWin, setFundingWin] = useState<FundingWindow>("7d");
  const focusedTile = useRef<Tile | null>(null);
  const chartKeys = useRef<((event: ReactKeyboardEvent) => boolean) | null>(null);
  const spec = TAB_FEED[tab];
  const feedInterval = spec.interval ?? interval;
  const { feed, now, retry } = useMarketDetail(coin, feedInterval, spec.sections, true, spec.candles);
  const loading = feed.status === "loading";
  const detail = feed.status === "ready" ? feed.data : undefined;
  const stats = ready(detail?.stats);
  const price = stats?.price ?? listRow?.price ?? null;
  const change = stats?.change24h ?? listRow?.change24h ?? null;
  const leverage = stats?.maxLeverage ?? listRow?.maxLeverage ?? null;
  const copy = (text: string, what: string) => onCopy?.(text, what);
  const copyTile = (t: Tile) => {
    if (t.raw !== null) copy(t.raw, t.label);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // On the Chart tab, ←/→, +/−, 0 and 1–6 drive the chart wherever focus is in the detail.
    const target = event.target as HTMLElement;
    if (tab === "chart" && chartKeys.current && !target.closest("button, a, input") && chartKeys.current(event)) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "c") {
      if (typeof window !== "undefined" && window.getSelection()?.toString()) return;
      event.preventDefault();
      event.stopPropagation();
      const t = focusedTile.current;
      if (t && t.raw !== null) copyTile(t);
      else if (price !== null) copy(String(price), `${label} price`);
    }
  };

  return (
    <div tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col outline-none" data-markets-detail={coin} onKeyDown={onKeyDown}>
      <div className="flex shrink-0 flex-wrap items-center gap-3 px-4 pt-3">
        {onBack ? (
          <button
            type="button"
            aria-label="Back to markets"
            title="Back (Esc)"
            onClick={onBack}
            className="rounded-md p-1 text-content/55 hover:bg-content/10 hover:text-content"
          >
            <ArrowLeft className="size-4" strokeWidth={1.75} />
          </button>
        ) : null}
        <span className={`flex size-8 shrink-0 items-center justify-center rounded-full text-[13px] font-medium ${avatarClass(coin)}`} aria-hidden>
          {avatarLetter(coin)}
        </span>
        <div className="flex min-w-0 flex-col">
          <h2 className="flex items-baseline gap-2 text-[15px] font-medium text-content">
            {ticker?.name ?? label}
            {ticker?.scale ? <span className="text-[12px] font-normal text-content/45" title="Price per 1000 units">×{ticker.scale}</span> : null}
            {ticker?.venue ? (
              <span className="rounded border border-stroke px-1 text-[10px] font-normal uppercase tracking-wide text-content/45" data-venue-chip title={`${ticker.venue} builder market`}>
                {ticker.venue}
              </span>
            ) : null}
            <span className="text-[12px] font-normal text-content/45">{leverage ? `${formatLeverage(leverage)} perp` : "perp"}</span>
          </h2>
          <span className="text-[11px] text-content/45">
            {feed.status === "ready" ? `Public data · ${updatedLabel(feed.fetchedAt, now)}` : "Hyperliquid public data"}
          </span>
        </div>
        <div className="flex items-baseline gap-2">
          <span className={`${TYPE.hero} text-content`} data-hero-price>
            {formatPrice(price)}
          </span>
          {change !== null ? <Pill tone={signTone(change)}>{formatPercent(change)}</Pill> : null}
        </div>
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            aria-pressed={watched}
            onClick={onToggleWatch}
            title={watched ? "Remove from watchlist (W)" : "Add to watchlist (W)"}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-content/75 hover:bg-content/10 hover:text-content"
          >
            <Star className={`size-3.5 ${watched ? TONE_TEXT.warn : ""}`} strokeWidth={1.75} />
            {watched ? "Watching" : "Watch"}
          </button>
          <button
            type="button"
            onClick={() => onOpenUrl?.(hyperliquidUrl(coin))}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-content/75 hover:bg-content/10 hover:text-content"
          >
            <ExternalLink className="size-3.5" strokeWidth={1.75} />
            Hyperliquid
          </button>
          {onOpenMenu ? (
            <button
              type="button"
              aria-label={`Actions for ${label}`}
              title="Actions (⌘K)"
              onClick={(event) => onOpenMenu(event.currentTarget)}
              className="rounded-md p-1 text-content/55 hover:bg-content/10 hover:text-content"
            >
              <MoreHorizontal className="size-4" strokeWidth={1.75} />
            </button>
          ) : null}
        </div>
      </div>
      <div role="tablist" aria-label="Market detail" className="flex shrink-0 gap-1 border-b border-stroke px-4 pb-2 pt-3">
        {DETAIL_TABS.map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            tabIndex={tab === id ? 0 : -1}
            onClick={() => onTab?.(id)}
            className={`rounded-md px-2.5 py-1 text-[13px] ${
              tab === id ? "bg-content/12 text-content" : "text-content/55 hover:bg-content/8 hover:text-content"
            }`}
          >
            {DETAIL_TAB_LABELS[id]}
          </button>
        ))}
      </div>
      <div role="tabpanel" aria-label={DETAIL_TAB_LABELS[tab]} className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4">
        {feed.status === "unavailable" ? (
          <Unavailable message={feed.error} onRetry={retry} />
        ) : tab === "overview" ? (
          <>
            <Block title="Market" summary={stats ? `${leverage ? `Up to ${formatLeverage(leverage)} · ` : ""}funding pill vs the 0.00125%/h baseline` : undefined}>
              <SectionState section={detail?.stats} loading={loading} onRetry={retry}>
                {(s) => (
                  <TileGrid
                    tiles={overviewTiles(coin, s, ready(detail?.candles)?.candles ?? null)}
                    onCopy={copyTile}
                    onFocusTile={(t) => (focusedTile.current = t)}
                  />
                )}
              </SectionState>
            </Block>
            <Block title="Insights" summary={detail ? `Computed from live snapshots · ${clock(detail.fetchedAt)}` : undefined}>
              {loading ? (
                <Loading />
              ) : (
                <Insights
                  items={marketInsights({
                    stats,
                    day: ready(detail?.candles)?.candles ?? null,
                    book: ready(detail?.book),
                    trades: ready(detail?.trades),
                    now,
                  })}
                />
              )}
            </Block>
          </>
        ) : tab === "chart" ? (
          <ChartTab
            coin={coin}
            interval={interval}
            onInterval={setIntervalValue}
            mode={mode}
            onMode={setMode}
            section={detail?.candles}
            loading={loading}
            onRetry={retry}
            livePrice={stats?.price ?? null}
            onCopyTile={copyTile}
            onFocusTile={(t) => (focusedTile.current = t)}
            onOpenUrl={onOpenUrl}
            chartKeys={chartKeys}
            cwd={cwd}
            tvOverride={tvOverride}
          />
        ) : tab === "book" ? (
          <SectionState section={detail?.book} loading={loading} onRetry={retry}>
            {(book) => (
              <>
                <TileGrid tiles={bookTiles(book)} columns={5} onCopy={copyTile} onFocusTile={(t) => (focusedTile.current = t)} />
                <BookTable book={book} now={now} />
              </>
            )}
          </SectionState>
        ) : tab === "trades" ? (
          <SectionState section={detail?.trades} loading={loading} onRetry={retry}>
            {(trades) => (
              <TradesTab
                trades={trades}
                volume24h={stats?.volume24h ?? null}
                now={now}
                onCopyTile={copyTile}
                onFocusTile={(t) => (focusedTile.current = t)}
              />
            )}
          </SectionState>
        ) : (
          <SectionState section={detail?.funding} loading={loading} onRetry={retry}>
            {(funding) => (
              <FundingTab
                rate={stats?.funding ?? funding.latestRate}
                settlements={funding.settlements}
                window={fundingWin}
                onWindow={setFundingWin}
                onCopyTile={copyTile}
                onFocusTile={(t) => (focusedTile.current = t)}
              />
            )}
          </SectionState>
        )}
      </div>
    </div>
  );
}

function Insights({ items }: { items: ReturnType<typeof marketInsights> }) {
  if (!items.length) return <div className="text-[12px] text-content/50">Not enough live data for insights yet.</div>;
  return (
    <ul className="flex flex-col divide-y divide-stroke rounded-lg border border-stroke" aria-label="Insights">
      {items.map((item) => (
        <li key={item.label} className="flex min-h-10 items-center gap-3 px-3 py-2">
          <span aria-hidden className={`size-2 shrink-0 rounded-full ${TONE_BG[item.tone]}`} />
          <span className="min-w-0 flex-1">
            <span className="block text-[13px] text-content">{item.label}</span>
            <span className="block truncate text-[12px] text-content/50">{item.detail}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function ChartTab({
  coin,
  interval,
  onInterval,
  mode,
  onMode,
  section,
  loading,
  onRetry,
  livePrice,
  onCopyTile,
  onFocusTile,
  onOpenUrl,
  chartKeys,
  cwd = "",
  tvOverride,
}: {
  coin: string;
  interval: CandleInterval;
  onInterval: (interval: CandleInterval) => void;
  mode: ChartMode;
  onMode: (mode: ChartMode) => void;
  section: MarketDetail["candles"] | undefined;
  loading: boolean;
  onRetry: () => void;
  livePrice: number | null;
  onCopyTile: (tile: Tile) => void;
  onFocusTile: (tile: Tile | null) => void;
  onOpenUrl?: (url: string) => void;
  chartKeys: MutableRefObject<((event: ReactKeyboardEvent) => boolean) | null>;
  cwd?: string;
  tvOverride?: string;
}) {
  const tv = tvSymbolFor({ source: "hyperliquid", symbol: coin, tvOverride });
  const data = ready(section);
  // A section answered for another interval (in flight during a switch) is not shown.
  const candles: Candle[] = data && data.interval === interval ? data.candles : [];
  const summary = candleSummary(candles);
  const tiles: Tile[] = summary
    ? [
        { id: "chart-change", label: "Change", value: formatPercent(summary.change), raw: summary.change === null ? null : String(summary.change * 100), detail: `over ${summary.count} × ${interval}`, tone: signTone(summary.change) },
        { id: "chart-high", label: "High", value: formatPrice(summary.high), raw: String(summary.high), detail: `${interval} window` },
        { id: "chart-low", label: "Low", value: formatPrice(summary.low), raw: String(summary.low), detail: `${interval} window` },
        { id: "chart-range", label: "Range", value: summary.low ? `${((summary.high / summary.low - 1) * 100).toFixed(1)}%` : "—", raw: summary.low ? String((summary.high / summary.low - 1) * 100) : null, detail: `last ${formatPrice(summary.close)}` },
      ]
    : [];
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <IntervalPicker value={interval} onChange={onInterval} />
        <Segmented label="Chart type" options={["candles", "line"] as const} value={mode} onChange={onMode} render={(m) => (m === "candles" ? "Candles" : "Line")} />
        {summary ? (
          <span className="flex items-center gap-2 text-[12px] text-content/50">
            <Pill tone={signTone(summary.change)}>{formatPercent(summary.change)}</Pill>
            over {summary.count} × {interval} · high {formatPrice(summary.high)} · low {formatPrice(summary.low)}
          </span>
        ) : null}
        <span className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={() => onOpenUrl?.(tv.url)}
            title={tv.symbol ? `TradingView ${tv.symbol}` : "No known TradingView symbol: opens a TradingView search"}
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[12px] text-content/60 hover:bg-content/10 hover:text-content"
          >
            <ExternalLink className="size-3.5" strokeWidth={1.75} /> {tv.symbol ? "Open in TradingView" : "Search on TradingView"}
            {tv.approximate ? (
              <span className="rounded border border-stroke px-1 text-[10px] text-content/50" data-approximate title="This TradingView symbol is a best guess">
                approximate
              </span>
            ) : null}
          </button>
        </span>
      </div>
      {loading || !section || (data && data.interval !== interval) ? (
        <div className="flex h-[360px] items-center justify-center"><Loading label="Loading candles…" /></div>
      ) : section.status !== "ready" ? (
        <Unavailable message={section.status === "unavailable" ? section.error : "Candles were not requested."} onRetry={onRetry} />
      ) : candles.length < 2 ? (
        <div className="text-[12px] text-content/50">Not enough candles to chart.</div>
      ) : (
        <PriceChart
          key={interval}
          candles={candles}
          intervalMs={INTERVAL_MS[interval]}
          mode={mode}
          livePrice={livePrice}
          label={`${coinLabel(coin)} ${interval}`}
          cwd={cwd}
          keyRef={chartKeys}
          onIntervalKey={(i) => {
            const next = CANDLE_INTERVALS[i];
            if (next) onInterval(next);
          }}
        />
      )}
      <div className="text-[11px] text-content/40">
        Scroll or pinch to zoom · drag to pan · double-click to reset · focused: ←/→ crosshair, +/− zoom, 1–6 interval · Indicators menu top right
      </div>
      {tiles.length ? <TileGrid tiles={tiles} onCopy={onCopyTile} onFocusTile={onFocusTile} /> : null}
    </>
  );
}

const TH = `${TYPE.header} px-2 py-1.5 text-right`;

function BookTable({ book, now }: { book: Book; now: number }) {
  const table = bookTable(book);
  const decimals = tickDecimals(table.rows.flatMap((r) => [r.bid?.px, r.ask?.px]).filter((n): n is number => n !== undefined));
  const status = snapshotStatus(book.time, now);
  return (
    <Block
      title="Order book"
      summary={
        <span className={status.stale ? TONE_TEXT.warn : undefined} data-book-status>
          {status.text} · {table.bids} bids / {table.asks} asks
        </span>
      }
    >
      <table className="w-full text-[13px] tabular-nums" aria-label="Order book">
        <thead>
          <tr>
            <th className={TH}>Bid price</th>
            <th className={TH}>Size</th>
            <th className={TH}>Cumulative</th>
            <th className={TH}>Ask price</th>
            <th className={TH}>Size</th>
            <th className={TH}>Cumulative</th>
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row, i) => (
            <tr key={i} className="h-8 border-t border-stroke/70">
              <td className={`px-2 text-right ${TONE_TEXT.up}`}>{row.bid ? formatTickPrice(row.bid.px, decimals) : "—"}</td>
              <td className="px-2 text-right text-content/75">{row.bid ? formatAmount(row.bid.sz) : "—"}</td>
              <td className="relative px-2 text-right text-content/75">
                {row.bid ? <span aria-hidden className={`absolute inset-y-1 right-0 rounded-sm ${TONE_DEPTH.up}`} style={{ width: `${row.bid.fill * 100}%` }} /> : null}
                <span className="relative">{row.bid ? formatAmount(row.bid.total) : "—"}</span>
              </td>
              <td className={`px-2 text-right ${TONE_TEXT.down}`}>{row.ask ? formatTickPrice(row.ask.px, decimals) : "—"}</td>
              <td className="px-2 text-right text-content/75">{row.ask ? formatAmount(row.ask.sz) : "—"}</td>
              <td className="relative px-2 text-right text-content/75">
                {row.ask ? <span aria-hidden className={`absolute inset-y-1 left-0 rounded-sm ${TONE_DEPTH.down}`} style={{ width: `${row.ask.fill * 100}%` }} /> : null}
                <span className="relative">{row.ask ? formatAmount(row.ask.total) : "—"}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className={TYPE.caption} data-book-spread>
        {table.mid === null
          ? "Spread / mid unavailable · one or both sides missing"
          : `Spread ${formatTickPrice(table.spread, decimals)}${table.spreadBps !== null ? ` (${table.spreadBps.toFixed(2)} bps)` : ""} · mid ${formatTickPrice(table.mid, Math.min(6, decimals + 1))}`}
        {" · cumulative size from the best price outward, both sides on one scale"}
        {table.largest > 0 ? ` (${formatAmount(table.largest)} = full bar)` : ""}
      </div>
    </Block>
  );
}

function TradesTab({
  trades,
  volume24h,
  now,
  onCopyTile,
  onFocusTile,
}: {
  trades: Trade[];
  volume24h: number | null;
  now: number;
  onCopyTile: (tile: Tile) => void;
  onFocusTile: (tile: Tile | null) => void;
}) {
  // Flow outlives one poll's tape: trades seen while this tab is open, in memory only.
  const log = useRef(new Map<string, Trade>());
  const [, setVersion] = useState(0);
  useEffect(() => {
    addToFlowLog(log.current, trades, Date.now());
    setVersion((v) => v + 1);
  }, [trades]);
  const shown = useMemo(() => [...trades].sort((a, b) => b.time - a.time).slice(0, 25), [trades]);
  const decimals = tickDecimals(shown.map((t) => t.px));
  const large = largeTradeThreshold(volume24h);
  const flow = flowByMinute([...log.current.values()], now);
  return (
    <>
      <TileGrid tiles={tradeTiles(trades, volume24h, now)} onCopy={onCopyTile} onFocusTile={onFocusTile} />
      <Block title="Recent trades" summary={shown.length ? `Newest first · last trade ${clock(shown[0].time)}` : "No recent trades"}>
        <table className="w-full text-[13px] tabular-nums" aria-label="Recent trades">
          <thead>
            <tr>
              <th className={`${TYPE.header} px-2 py-1.5 text-left`}>Side</th>
              <th className={TH}>Price</th>
              <th className={TH}>Size</th>
              <th className={TH}>Value</th>
              <th className={TH}>Time</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((t) => {
              const value = t.px * t.sz;
              return (
                <tr key={`${t.tid ?? t.time}-${t.px}-${t.sz}-${t.side}`} className="h-8 border-t border-stroke/70">
                  <td className={`px-2 text-left ${TONE_TEXT[t.side === "buy" ? "up" : "down"]}`}>{t.side === "buy" ? "Buy" : "Sell"}</td>
                  <td className="px-2 text-right text-content">{formatTickPrice(t.px, decimals)}</td>
                  <td className="px-2 text-right text-content/75">{formatAmount(t.sz)}</td>
                  <td className={`px-2 text-right ${value >= large ? TONE_TEXT.warn : "text-content/75"}`}>{formatUsd(value)}</td>
                  <td className="px-2 text-right text-content/50">{clock(t.time)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Block>
      <Block title="Flow by minute" summary={flow.length ? `Buys vs sells since ${hourMinute(flow[flow.length - 1].start)} · newest first` : "Waiting for trades…"}>
        <table className="w-full text-[13px] tabular-nums" aria-label="Flow by minute">
          <thead>
            <tr>
              <th className={`${TYPE.header} px-2 py-1.5 text-left`}>Minute</th>
              <th className={TH}>Buys</th>
              <th className={TH}>Sells</th>
              <th className={TH}>Net</th>
              <th className={`${TYPE.header} px-2 py-1.5 text-left`}>Flow</th>
            </tr>
          </thead>
          <tbody>
            {flow.map((b) => {
              const net = b.buy - b.sell;
              const max = Math.max(1, ...b.up, ...b.down);
              return (
                <tr key={b.start} className="h-8 border-t border-stroke/70">
                  <td className="px-2 text-left text-content/75">{hourMinute(b.start)}</td>
                  <td className="px-2 text-right text-content/75">{formatUsd(b.buy)}</td>
                  <td className="px-2 text-right text-content/75">{formatUsd(b.sell)}</td>
                  <td className={`px-2 text-right ${TONE_TEXT[signTone(net)]}`}>{formatSignedUsd(net)}</td>
                  <td className="px-2">
                    <span className="flex h-6 items-center gap-px" aria-hidden>
                      {b.up.map((u, i) => (
                        <span key={i} className="flex h-full w-1.5 flex-col justify-center">
                          <span className="flex h-1/2 items-end"><span className={`w-full rounded-t-[1px] ${TONE_BG.up}`} style={{ height: `${(u / max) * 100}%` }} /></span>
                          <span className="flex h-1/2 items-start"><span className={`w-full rounded-b-[1px] ${TONE_BG.down}`} style={{ height: `${(b.down[i] / max) * 100}%` }} /></span>
                        </span>
                      ))}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div className={TYPE.caption}>Bars: buys (up) and sells (down) per 10 s, each minute on its own scale · the current minute is still filling</div>
      </Block>
    </>
  );
}

function FundingTab({
  rate,
  settlements,
  window,
  onWindow,
  onCopyTile,
  onFocusTile,
}: {
  rate: number | null;
  settlements: FundingSettlement[];
  window: FundingWindow;
  onWindow: (window: FundingWindow) => void;
  onCopyTile: (tile: Tile) => void;
  onFocusTile: (tile: Tile | null) => void;
}) {
  const rows = fundingWindow(settlements, window);
  const values = rows.map(settlementApr);
  const delta = fundingDelta(rate);
  const w = 600;
  const h = 160;
  const lo = Math.min(0, BASELINE_APR, ...values);
  const hi = Math.max(BASELINE_APR, ...values, lo + 1);
  const y = (v: number) => 6 + (1 - (v - lo) / (hi - lo)) * (h - 12);
  const points = values.map((v, i) => `${((i / Math.max(1, values.length - 1)) * w).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const hours = settlements.length;
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <span className={`${TYPE.hero} text-content`}>{formatFundingApr(rate)} APR</span>
        {delta ? <Pill tone={delta.tone}>{delta.text}</Pill> : null}
        <span className="text-[12px] text-content/50" title={formatFundingRate(rate)}>
          {formatFundingRate(rate)} · current hourly rate, annualised
        </span>
        <span className="ml-auto">
          <Segmented label="Funding window" options={FUNDING_WINDOWS} value={window} onChange={onWindow} />
        </span>
      </div>
      {values.length >= 2 ? (
        <svg role="img" aria-label={`Hourly funding APR, last ${values.length} hours`} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="h-40 w-full" data-funding-chart>
          <line x1={0} x2={w} y1={y(0)} y2={y(0)} className="stroke-content/20" strokeWidth={1} vectorEffect="non-scaling-stroke" />
          <line x1={0} x2={w} y1={y(BASELINE_APR)} y2={y(BASELINE_APR)} className="stroke-content/35" strokeDasharray="4 4" strokeWidth={1} vectorEffect="non-scaling-stroke" />
          <polyline points={points} fill="none" strokeWidth={1.5} vectorEffect="non-scaling-stroke" className={rate !== null && rate < 0 ? "stroke-[#4790F4]" : "stroke-[#2EBF70] [html.theme-light_&]:stroke-[#1A8A4F]"} />
        </svg>
      ) : (
        <div className="text-[12px] text-content/50">No settlements in this window.</div>
      )}
      <div className={TYPE.caption}>
        Line: hourly funding × 8,760 as APR · dashed: the 0.00125%/h baseline (≈ 11%) · above 0, longs pay shorts
        {window === "7d" && hours < 24 * 7 ? ` · ${hours} h of history returned` : ""}
      </div>
      <TileGrid tiles={fundingTiles(rate, settlements)} onCopy={onCopyTile} onFocusTile={onFocusTile} />
    </>
  );
}

import type { ReactNode } from "react";
import { AlertCircle, LoaderCircle } from "../../../shared/ui/icons";
import type { Book, Candle, Funding, MarketStats, Section, Trade } from "../model/marketsFeeds";
import {
  formatAmount,
  formatFundingApr,
  formatFundingRate,
  formatLeverage,
  formatPercent,
  formatPrice,
  formatUsd,
  fundingTone,
  signTone,
  type Tone,
} from "../model/marketsFormat";
import { sparkPath } from "../model/sparklines";
import { hlTicker, coinLabel } from "../model/tickers";
import { PILL, PILL_BASE, TONE_DEPTH, TONE_STROKE, TONE_TEXT, TYPE } from "./marketsTokens";
import { PriceChart } from "./PriceChart";

/** Text colour for a signed value (up green, down red, zero/missing muted). */
export const signClass = (value: number | null) => TONE_TEXT[signTone(value)];

export function Pill({ tone, children, title }: { tone: Tone; children: ReactNode; title?: string }) {
  return (
    <span className={`${PILL_BASE} ${PILL[tone]}`} title={title}>
      {children}
    </span>
  );
}

/**
 * A market's name as people read it: `TSLA` with a small muted venue chip for
 * builder markets, `PEPE ×1000` for k-prefixed ones. Never a `dex:` prefix.
 */
export function TickerName({ coin, className = "" }: { coin: string; className?: string }) {
  const ticker = hlTicker(coin);
  if (!ticker) return <span className={className}>{coinLabel(coin)}</span>;
  return (
    <span className={`inline-flex min-w-0 items-baseline gap-1.5 ${className}`} data-ticker-name={ticker.display}>
      <span className="truncate">{ticker.name}</span>
      {ticker.scale ? (
        <span className="shrink-0 text-[11px] text-content/45" title="Price per 1000 units">
          ×{ticker.scale}
        </span>
      ) : null}
      {ticker.venue ? (
        <span
          className="shrink-0 rounded border border-stroke px-1 text-[9px] uppercase leading-[14px] tracking-wide text-content/40"
          data-venue-chip
          title={`${ticker.venue} builder market`}
        >
          {ticker.venue}
        </span>
      ) : null}
    </span>
  );
}

export function Panel({
  title,
  aside,
  children,
  className = "",
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`flex min-w-0 flex-col rounded-xl border border-stroke ${className}`}>
      <header className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-stroke px-3">
        <h3 className={TYPE.sectionTitle}>{title}</h3>
        {aside}
      </header>
      <div className="min-h-0 flex-1 p-3">{children}</div>
    </section>
  );
}

export function Unavailable({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex items-start gap-2 text-[12px] text-content/70">
      <AlertCircle className={`mt-px size-3.5 shrink-0 ${TONE_TEXT.warn}`} strokeWidth={1.75} />
      <div className="min-w-0">
        <div className="font-medium text-content">Unavailable</div>
        <div className="break-words text-content/60">{message}</div>
        {onRetry ? (
          <button
            type="button"
            onClick={onRetry}
            className="mt-1.5 rounded-md border border-content/15 px-2 py-0.5 text-[11px] text-content/80 hover:border-content/30 hover:bg-content/10"
          >
            Retry
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function Loading({ label = "Loading live data…" }: { label?: string }) {
  return (
    <div role="status" className="flex items-center gap-2 text-[12px] text-content/50">
      <LoaderCircle className="size-3.5 animate-spin" strokeWidth={1.75} />
      {label}
    </div>
  );
}

/** Renders a detail section: loading before the first answer, unavailable per feed. */
export function SectionBody<T>({
  section,
  loading,
  onRetry,
  children,
}: {
  section: Section<T> | undefined;
  loading: boolean;
  onRetry?: () => void;
  children: (data: T) => ReactNode;
}) {
  if (loading || !section) return <Loading />;
  if (section.status === "unavailable") return <Unavailable message={section.error} onRetry={onRetry} />;
  if (section.status === "absent") return <Unavailable message="This feed was not requested." />;
  return <>{children(section.data)}</>;
}

/** 56×18 row sparkline; nothing when there are no fresh closes. */
export function Sparkline({ closes, width = 56, height = 18 }: { closes: readonly number[] | null; width?: number; height?: number }) {
  if (!closes || closes.length < 2) return <span aria-hidden className="inline-block" style={{ width, height }} />;
  const tone: Tone = closes[closes.length - 1] > closes[0] ? "up" : closes[closes.length - 1] < closes[0] ? "down" : "muted";
  return (
    <svg
      role="img"
      aria-label={`24h trend ${tone === "up" ? "up" : tone === "down" ? "down" : "flat"}`}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="shrink-0"
      data-sparkline
    >
      <polyline
        points={sparkPath(closes, width, height)}
        fill="none"
        strokeWidth={1.25}
        strokeLinejoin="round"
        strokeLinecap="round"
        className={TONE_STROKE[tone]}
      />
    </svg>
  );
}

/** Infers the candle interval (ms) from the median spacing. */
function spacing(candles: readonly Candle[]): number {
  const gaps = candles.slice(1).map((c, i) => c.t - candles[i].t).filter((g) => g > 0).sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)] ?? 3_600_000;
}

/** A compact chart for dashboards: the same canvas chart, without the toolbar. */
export function CandleChart({ candles }: { candles: readonly Candle[] }) {
  if (candles.length < 2) return <div className="text-[12px] text-content/50">Not enough candles to chart.</div>;
  return <PriceChart candles={candles} intervalMs={spacing(candles)} height={200} compact />;
}

export function BookView({ book }: { book: Book }) {
  const max = Math.max(1, ...book.bids.map((l) => l.sz), ...book.asks.map((l) => l.sz));
  const side = (levels: Book["bids"], tone: "up" | "down") =>
    levels.map((level) => (
      <div key={level.px} className="relative flex justify-between px-1 py-px text-[12px] tabular-nums">
        <span aria-hidden className={`absolute inset-y-0 right-0 ${TONE_DEPTH[tone]}`} style={{ width: `${(level.sz / max) * 100}%` }} />
        <span className={`relative ${TONE_TEXT[tone]}`}>{formatPrice(level.px)}</span>
        <span className="relative text-content/70">{formatAmount(level.sz)}</span>
      </div>
    ));
  const spread = book.bids[0] && book.asks[0] ? book.asks[0].px - book.bids[0].px : null;
  return (
    <div aria-label="Order book">
      {side([...book.asks].reverse(), "down")}
      <div className="my-1 border-y border-stroke py-0.5 text-center text-[11px] text-content/45">
        Spread {spread === null ? "—" : formatPrice(spread)}
      </div>
      {side(book.bids, "up")}
    </div>
  );
}

export function TradesView({ trades }: { trades: readonly Trade[] }) {
  if (!trades.length) return <div className="text-[12px] text-content/50">No recent trades.</div>;
  return (
    <div aria-label="Recent trades">
      {trades.map((t) => (
        <div key={`${t.tid ?? t.time}-${t.px}-${t.sz}-${t.side}`} className="flex justify-between px-1 py-px text-[12px] tabular-nums">
          <span className={TONE_TEXT[t.side === "buy" ? "up" : "down"]}>{formatPrice(t.px)}</span>
          <span className="text-content/70">{formatAmount(t.sz)}</span>
          <span className="text-content/45">{new Date(t.time).toLocaleTimeString("en-GB", { hour12: false })}</span>
        </div>
      ))}
    </div>
  );
}

export function FundingView({ funding }: { funding: Funding }) {
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12px]">
      <Stat label="Latest" value={`${formatFundingApr(funding.latestRate)} APR`} tone={TONE_TEXT[fundingTone(funding.latestRate)]} title={formatFundingRate(funding.latestRate)} />
      <Stat label={`Mean ${funding.hours}h`} value={`${formatFundingApr(funding.meanRate)} APR`} tone={TONE_TEXT[fundingTone(funding.meanRate)]} title={formatFundingRate(funding.meanRate)} />
      <Stat label="Regime" value={funding.regime ?? "—"} />
    </div>
  );
}

export function Stat({ label, value, tone = "text-content", title }: { label: string; value: string; tone?: string; title?: string }) {
  return (
    <div className="min-w-0" title={title}>
      <div className={TYPE.label}>{label}</div>
      <div className={`truncate text-[13px] tabular-nums ${tone}`}>{value}</div>
    </div>
  );
}

export function StatsView({ stats, funding }: { stats: MarketStats; funding?: Section<Funding> }) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
      <Stat label="Price" value={formatPrice(stats.price)} />
      <Stat label="24h" value={formatPercent(stats.change24h)} tone={signClass(stats.change24h)} />
      <Stat label="24h volume" value={formatUsd(stats.volume24h)} />
      <Stat label="Open interest" value={formatUsd(stats.openInterestUsd)} />
      <Stat
        label="Funding"
        value={`${formatFundingApr(stats.funding)} APR`}
        tone={TONE_TEXT[fundingTone(stats.funding)]}
        title={formatFundingRate(stats.funding)}
      />
      <Stat label="Mark" value={formatPrice(stats.mark)} />
      <Stat label="Max leverage" value={formatLeverage(stats.maxLeverage)} />
      {funding && funding.status === "unavailable" ? (
        <div className="col-span-full">
          <Unavailable message={`Funding history: ${funding.error}`} />
        </div>
      ) : null}
    </div>
  );
}

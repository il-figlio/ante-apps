import type { MarketRow } from "../model/marketsFeeds";
import { formatPercent, formatPrice, signTone } from "../model/marketsFormat";
import { isLinkOnly, quoteFor, tvSymbolFor, type Ticker } from "../model/tickers";
import { ExternalLink } from "../../../shared/ui/icons";
import { PILL, PILL_BASE } from "./marketsTokens";
import { Sparkline, TickerName } from "./widgets";

/**
 * The watchlist as a strip in the Markets header: price, 24h change and a mini
 * sparkline per Hyperliquid ticker, in watchlist order. A TradingView ticker is
 * a link chip: it opens in the default browser and has no price here.
 */
export function TickerStrip({
  tickers,
  rows,
  spark,
  selected,
  onOpen,
  onOpenUrl,
  railOpen,
  onToggleRail,
}: {
  tickers: readonly Ticker[];
  /** The live market list while it is fresh; null otherwise. */
  rows: readonly MarketRow[] | null;
  spark: (coin: string) => number[] | null;
  selected: string | null;
  onOpen: (coin: string) => void;
  onOpenUrl: (url: string) => void;
  railOpen: boolean;
  onToggleRail: () => void;
}) {
  const byCoin = new Map((rows ?? []).map((row) => [row.coin, row]));
  return (
    <div className="flex shrink-0 items-stretch border-b border-stroke" data-ticker-strip role="region" aria-label="Watchlist tickers">
      <div className="flex min-w-0 flex-1 items-stretch gap-1 overflow-x-auto px-3 py-1.5">
        {tickers.length === 0 ? (
          <span className="self-center px-1 text-[12px] text-content/45">
            No tickers yet. Star a market, or open the watchlist to add one.
          </span>
        ) : (
          tickers.map((ticker) =>
            isLinkOnly(ticker) ? (
              <button
                key={ticker.id}
                type="button"
                data-ticker={ticker.id}
                onClick={() => onOpenUrl(tvSymbolFor(ticker).url)}
                title={`Open ${ticker.symbol} on TradingView`}
                className="flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-left text-[12px] text-content/80 hover:bg-content/[0.07]"
              >
                <span className="text-[13px] text-content">{ticker.name}</span>
                <span className="rounded border border-stroke px-1 text-[9px] uppercase leading-[14px] tracking-wide text-content/40">
                  {ticker.exchange} · TV
                </span>
                <ExternalLink className="size-3 text-content/40" strokeWidth={1.75} />
              </button>
            ) : (
              <HlChip
                key={ticker.id}
                ticker={ticker}
                row={byCoin.get(ticker.symbol) ?? null}
                closes={spark(ticker.symbol)}
                active={selected === ticker.symbol}
                onOpen={() => onOpen(ticker.symbol)}
              />
            ),
          )
        )}
      </div>
      <button
        type="button"
        aria-pressed={railOpen}
        onClick={onToggleRail}
        className={`m-1.5 shrink-0 rounded-md px-2.5 text-[12px] ${
          railOpen ? "bg-content/12 text-content" : "text-content/60 hover:bg-content/[0.07] hover:text-content"
        }`}
      >
        Watchlist
      </button>
    </div>
  );
}

function HlChip({
  ticker,
  row,
  closes,
  active,
  onOpen,
}: {
  ticker: Ticker;
  row: MarketRow | null;
  closes: number[] | null;
  active: boolean;
  onOpen: () => void;
}) {
  const quote = quoteFor(row, closes);
  const title =
    quote.from === "candles"
      ? `${ticker.display}: last hourly close; change since the first of the last ${closes?.length ?? 0} hours`
      : ticker.display;
  return (
    <button
      type="button"
      data-ticker={ticker.id}
      onClick={onOpen}
      title={title}
      aria-label={`Open ${ticker.display}`}
      className={`flex shrink-0 items-center gap-2 rounded-md px-2.5 py-1 text-left ${
        active ? "bg-content/[0.09]" : "hover:bg-content/[0.07]"
      }`}
    >
      <span className="flex flex-col items-start leading-tight">
        <TickerName coin={ticker.symbol} className="text-[13px] text-content" />
        <span className="text-[12px] tabular-nums text-content/70" data-ticker-price>
          {formatPrice(quote.price)}
        </span>
      </span>
      <span className="flex flex-col items-end gap-0.5">
        {quote.change === null ? (
          <span className="text-[11px] text-content/40">—</span>
        ) : (
          <span className={`${PILL_BASE} ${PILL[signTone(quote.change)]}`}>{formatPercent(quote.change, 1)}</span>
        )}
      </span>
      <Sparkline closes={closes} width={44} height={16} />
    </button>
  );
}

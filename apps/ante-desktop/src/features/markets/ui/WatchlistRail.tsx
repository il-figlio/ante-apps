import { useState } from "react";
import { ChevronDown as ArrowDown, ChevronUp as ArrowUp, ExternalLink, Plus, X } from "../../../shared/ui/icons";
import { FeedError } from "../model/marketsFeeds";
import { searchMarkets } from "../model/marketsBridge";
import {
  MENU_BAR_MAX,
  addTv,
  feedsMenuBar,
  isLinkOnly,
  menuBarCoins,
  moveItem,
  removeItem,
  setHl,
  setOverride,
  tickerOf,
  tvSymbolFor,
  type SearchHit,
  type Ticker,
  type WatchItem,
} from "../model/tickers";
import { TickerName } from "./widgets";

const INPUT =
  "h-7 min-w-0 flex-1 rounded-md bg-content/[0.06] px-2 text-[12px] text-content outline-none placeholder:text-content/35 focus:bg-content/[0.09]";
const ICON_BTN = "rounded p-1 text-content/45 hover:bg-content/10 hover:text-content disabled:opacity-30 disabled:hover:bg-transparent";

/**
 * This project's watchlist: order, TradingView symbols, link-only TradingView
 * tickers, a search for more markets, and whether the menu bar follows it.
 */
export function WatchlistRail({
  items,
  menuBar,
  problem,
  onItems,
  onMenuBar,
  onOpen,
  onOpenUrl,
}: {
  items: readonly WatchItem[];
  menuBar: boolean;
  /** Why changes are not being saved, when they are not. */
  problem: string | null;
  /** `change` gets the list as it is stored now, and is called at once. */
  onItems: (change: (items: readonly WatchItem[]) => WatchItem[]) => void;
  onMenuBar: (value: boolean) => void;
  onOpen: (coin: string) => void;
  onOpenUrl: (url: string) => void;
}) {
  const [tvDraft, setTvDraft] = useState("");
  const [tvError, setTvError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [editError, setEditError] = useState<string | null>(null);

  const tickers: Ticker[] = items.flatMap((item) => tickerOf(item) ?? []);
  const inMenuBar = new Set(menuBarCoins(items));
  const watched = new Set(items.filter((i) => i.source === "hyperliquid").map((i) => i.symbol));
  const overflow = tickers.filter(feedsMenuBar).length - MENU_BAR_MAX;

  const runSearch = async () => {
    const text = query.trim();
    if (!text) return;
    setSearching(true);
    setSearchError(null);
    try {
      setHits(await searchMarkets(text, 12));
    } catch (error) {
      setHits(null);
      setSearchError(error instanceof FeedError ? error.message : "Search is unavailable.");
    } finally {
      setSearching(false);
    }
  };

  const submitTv = () => {
    let error: string | undefined;
    onItems((stored) => {
      const result = addTv(stored, tvDraft);
      error = result.error;
      return result.items;
    });
    setTvError(error ?? null);
    if (!error) setTvDraft("");
  };

  const submitOverride = (id: string) => {
    const result = setOverride(items, id, editDraft);
    if (result.error) {
      setEditError(result.error);
      return;
    }
    setEditError(null);
    setEditing(null);
    onItems((stored) => setOverride(stored, id, editDraft).items);
  };

  return (
    <aside aria-label="Watchlist" data-watchlist-rail className="flex w-[280px] shrink-0 flex-col overflow-y-auto border-l border-stroke text-[12px]">
      <div className="flex items-baseline justify-between gap-2 px-3 pb-1 pt-3">
        <h3 className="text-[13px] font-medium text-content">Watchlist</h3>
        <span className="text-content/45">{items.length} this project</span>
      </div>
      {problem ? <div className="mx-3 mb-2 rounded-md bg-content/[0.06] px-2 py-1.5 text-content/60">{problem}</div> : null}
      <label className="mx-3 mb-2 flex items-start gap-2 text-content/70">
        <input type="checkbox" checked={menuBar} onChange={(event) => onMenuBar(event.target.checked)} className="mt-0.5" />
        <span>
          Menu bar follows this list
          <span className="block text-[11px] text-content/45">
            The first {MENU_BAR_MAX} Hyperliquid tickers, in this order. TradingView tickers never appear there.
            {overflow > 0 ? ` ${overflow} more not shown.` : ""}
          </span>
        </span>
      </label>
      <ul className="flex flex-col" aria-label="Watched tickers">
        {tickers.length === 0 ? <li className="px-3 py-2 text-content/45">Nothing watched yet.</li> : null}
        {tickers.map((ticker, index) => {
          const tv = tvSymbolFor(ticker);
          return (
            <li key={ticker.id} data-watch-item={ticker.id} className="group border-t border-stroke/60 px-3 py-1.5">
              <div className="flex items-center gap-1">
                {isLinkOnly(ticker) ? (
                  <span className="min-w-0 flex-1 truncate text-[13px] text-content">
                    {ticker.name}
                    <span className="ml-1.5 text-[10px] uppercase text-content/40">{ticker.exchange} · TV</span>
                  </span>
                ) : (
                  <button type="button" onClick={() => onOpen(ticker.symbol)} className="min-w-0 flex-1 text-left text-[13px] text-content">
                    <TickerName coin={ticker.symbol} />
                  </button>
                )}
                {inMenuBar.has(ticker.symbol) && menuBar ? (
                  <span className="shrink-0 text-[10px] text-content/40" title="Shown in the menu bar">
                    menu bar
                  </span>
                ) : null}
                <button type="button" className={ICON_BTN} aria-label={`Move ${ticker.display} up`} disabled={index === 0} onClick={() => onItems((stored) => moveItem(stored, ticker.id, -1))}>
                  <ArrowUp className="size-3" strokeWidth={1.75} />
                </button>
                <button type="button" className={ICON_BTN} aria-label={`Move ${ticker.display} down`} disabled={index === tickers.length - 1} onClick={() => onItems((stored) => moveItem(stored, ticker.id, 1))}>
                  <ArrowDown className="size-3" strokeWidth={1.75} />
                </button>
                <button type="button" className={ICON_BTN} aria-label={`Remove ${ticker.display}`} onClick={() => onItems((stored) => removeItem(stored, ticker.id))}>
                  <X className="size-3" strokeWidth={1.75} />
                </button>
              </div>
              <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-content/45">
                <button type="button" onClick={() => onOpenUrl(tv.url)} className="inline-flex items-center gap-1 hover:text-content" title={tv.symbol ?? "Search on TradingView"}>
                  <ExternalLink className="size-3" strokeWidth={1.75} />
                  {tv.symbol ?? "Search on TradingView"}
                </button>
                {tv.approximate ? (
                  <span className="rounded border border-stroke px-1 text-[9px] leading-[14px]" data-approximate title="This TradingView symbol is a best guess">
                    approximate
                  </span>
                ) : null}
                {!isLinkOnly(ticker) ? (
                  <button
                    type="button"
                    className="ml-auto hover:text-content"
                    onClick={() => {
                      setEditing(editing === ticker.id ? null : ticker.id);
                      setEditDraft(ticker.tvOverride ?? "");
                      setEditError(null);
                    }}
                  >
                    {ticker.tvOverride ? "Change" : "Set symbol"}
                  </button>
                ) : null}
              </div>
              {editing === ticker.id ? (
                <div className="mt-1 flex flex-col gap-1">
                  <div className="flex gap-1">
                    <input
                      aria-label={`TradingView symbol for ${ticker.display}`}
                      value={editDraft}
                      onChange={(event) => setEditDraft(event.target.value)}
                      onKeyDown={(event) => event.key === "Enter" && submitOverride(ticker.id)}
                      placeholder="NASDAQ:TSLA (empty clears)"
                      className={INPUT}
                    />
                    <button type="button" className="rounded-md px-2 text-content/70 hover:bg-content/10" onClick={() => submitOverride(ticker.id)}>
                      Save
                    </button>
                  </div>
                  {editError ? <span role="alert" className="text-content/55">{editError}</span> : null}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>

      <div className="mt-2 flex flex-col gap-1.5 border-t border-stroke px-3 py-3">
        <label className="text-[11px] text-content/45" htmlFor="watch-search">
          Add a Hyperliquid market
        </label>
        <div className="flex gap-1">
          <input
            id="watch-search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => event.key === "Enter" && void runSearch()}
            placeholder="TSLA, PEPE, HYPE…"
            className={INPUT}
          />
          <button type="button" disabled={searching || !query.trim()} onClick={() => void runSearch()} className="rounded-md px-2 text-content/70 hover:bg-content/10 disabled:opacity-40">
            {searching ? "…" : "Search"}
          </button>
        </div>
        {searchError ? <span role="alert" className="text-content/55">{searchError}</span> : null}
        {hits && hits.length === 0 ? <span className="text-content/45">No market matches “{query.trim()}”.</span> : null}
        {hits?.map((hit) => (
          <div key={hit.ticker.id} className="flex items-center gap-1.5">
            <TickerName coin={hit.ticker.symbol} className="min-w-0 flex-1 text-[13px] text-content" />
            <span className="shrink-0 text-[10px] uppercase text-content/40">{hit.ticker.market}</span>
            <button
              type="button"
              aria-label={watched.has(hit.ticker.symbol) ? `Remove ${hit.ticker.display}` : `Add ${hit.ticker.display}`}
              aria-pressed={watched.has(hit.ticker.symbol)}
              className={ICON_BTN}
              onClick={() => onItems((stored) => setHl(stored, hit.ticker.symbol, !watched.has(hit.ticker.symbol)))}
            >
              {watched.has(hit.ticker.symbol) ? <X className="size-3" strokeWidth={1.75} /> : <Plus className="size-3" strokeWidth={1.75} />}
            </button>
          </div>
        ))}

        <label className="mt-2 text-[11px] text-content/45" htmlFor="watch-tv">
          Add a TradingView ticker (link only)
        </label>
        <div className="flex gap-1">
          <input
            id="watch-tv"
            value={tvDraft}
            onChange={(event) => setTvDraft(event.target.value)}
            onKeyDown={(event) => event.key === "Enter" && submitTv()}
            placeholder="NASDAQ:TSLA or a TradingView link"
            className={INPUT}
          />
          <button type="button" disabled={!tvDraft.trim()} onClick={submitTv} className="rounded-md px-2 text-content/70 hover:bg-content/10 disabled:opacity-40">
            Add
          </button>
        </div>
        {tvError ? <span role="alert" className="text-content/55">{tvError}</span> : null}
        <span className="text-[11px] text-content/40">Opens in your browser. No TradingView prices are fetched here.</span>
      </div>
    </aside>
  );
}

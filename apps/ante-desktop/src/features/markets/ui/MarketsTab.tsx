import { openUrl } from "@tauri-apps/plugin-opener";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { copyText } from "../../../platform/tauri/clipboard";
import { Search, Star } from "../../../shared/ui/icons";
import { ExplorerMenu } from "../../files/ui/ExplorerMenu";
import { LIST_REFRESH_MS, updatedLabel } from "../model/liveFeed";
import { loadMarkets } from "../model/marketsBridge";
import type { MarketRow } from "../model/marketsFeeds";
import {
  BASELINE_APR,
  CROWDED_APR,
  avatarLetter,
  formatFundingApr,
  formatFundingRate,
  formatLeverage,
  formatPercent,
  formatPrice,
  formatUsd,
  fundingTone,
  hyperliquidUrl,
  signTone,
} from "../model/marketsFormat";
import {
  LIST_TABS,
  LIST_TAB_LABELS,
  flatRows,
  fundingStrip,
  listRows,
  missingFromFeed,
  moveCursor,
  overviewTiles,
  showsFunding,
  symmetricAxis,
  tabOrder,
  topMovers,
  type ListTab,
} from "../model/marketsList";
import { SPARK_ROWS } from "../model/sparklines";
import { coinLabel } from "../model/tickers";
import { DETAIL_TABS, MarketDetailPanel, type DetailTab } from "./MarketDetailPanel";
import { askAgentPrompt, rowMenuItems, setMenuBarTicker, type RowAction } from "./marketActions";
import { PILL, PILL_BASE, TONE_BG, TONE_TEXT, TYPE, avatarClass } from "./marketsTokens";
import { Loading, Sparkline, TickerName, Unavailable } from "./widgets";
import { useLiveFeed } from "./useLiveFeed";
import { useSparklines } from "./useSparklines";

const TAB_TITLE: Record<Exclude<ListTab, "overview">, string> = {
  all: "perps · by 24h volume",
  watchlist: "watched",
  gainers: "gainers · by 24h change",
  losers: "losers · by 24h change",
  funding: "perps · funding furthest from baseline",
};

type Menu = { coin: string; x: number; y: number } | { coin: string; anchor: HTMLElement };

const isTyping = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
/** Focusable controls keep their own keys (Enter, Space, Tab). */
const isControl = (el: EventTarget | null) =>
  el instanceof HTMLElement && !!el.closest("button:not([role='tab']), a, [role='menu'], [role='menuitem']");

const cycle = <T,>(list: readonly T[], current: T, delta: number): T =>
  list[(list.indexOf(current) + delta + list.length) % list.length];

export function MarketsTab({
  watchlist,
  onToggleWatch,
  selected,
  onSelect,
  onAddAlert,
  onAskAgent,
  cwd = "",
  tvOverrides,
  onRows,
}: {
  watchlist: readonly string[];
  onToggleWatch: (coin: string) => void;
  /** The coin whose detail is open. */
  selected: string | null;
  onSelect: (coin: string | null) => void;
  onAddAlert?: (coin: string) => void;
  onAskAgent?: (prompt: string) => void;
  /** The project the chart's indicator settings belong to. */
  cwd?: string;
  /** The user's TradingView symbols by Hyperliquid coin. */
  tvOverrides?: Readonly<Record<string, string>>;
  /** The live list, for the ticker strip; null while there is none. */
  onRows?: (rows: MarketRow[] | null, fetchedAt: number) => void;
}) {
  const [tab, setTab] = useState<ListTab>("all");
  const [detailTab, setDetailTab] = useState<DetailTab>("overview");
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState<string | null>(null);
  const [frozen, setFrozen] = useState<{ tab: ListTab; order: Map<string, number> } | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);

  const load = useCallback(() => loadMarkets().then((data) => ({ data: data.markets, fetchedAt: data.fetchedAt })), []);
  const { feed, now, retry } = useLiveFeed<MarketRow[]>(load, "list", LIST_REFRESH_MS);
  const rows = feed.status === "ready" ? feed.data : null;
  const rowsFetchedAt = feed.status === "ready" ? feed.fetchedAt : 0;
  useEffect(() => {
    onRows?.(rows, rowsFetchedAt);
  }, [rows, rowsFetchedAt, onRows]);
  // The strip must not keep showing a list this tab stopped refreshing.
  useEffect(() => () => onRows?.(null, 0), [onRows]);

  // Row order holds still under a selected row; it is captured, not re-ranked, on refresh.
  useEffect(() => {
    if (!cursor || !rows) {
      if (!cursor && frozen) setFrozen(null);
      return;
    }
    if (!frozen || frozen.tab !== tab) setFrozen({ tab, order: tabOrder(rows, tab) });
  }, [cursor, rows, tab, frozen]);

  const list = useMemo(
    () =>
      rows
        ? listRows({ rows, tab, query, watchlist, order: frozen && frozen.tab === tab ? frozen.order : null })
        : { pinned: [], ranked: [], total: 0 },
    [rows, tab, query, watchlist, frozen],
  );
  const ordered = useMemo(() => flatRows(list), [list]);
  const byCoin = useMemo(() => new Map((rows ?? []).map((row) => [row.coin, row])), [rows]);
  const watchSet = useMemo(() => new Set(watchlist), [watchlist]);

  const sparkCoins = useMemo(
    () => [...new Set([...watchlist, ...(tab === "overview" ? [] : ordered.slice(0, SPARK_ROWS).map((r) => r.coin))])],
    [watchlist, ordered, tab],
  );
  const spark = useSparklines(sparkCoins, !!rows && !selected);

  const notify = useCallback((text: string) => setNotice(text), []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 2500);
    return () => clearTimeout(timer);
  }, [notice]);

  const copy = useCallback(
    (text: string, what: string) => {
      copyText(text).then(
        () => notify(`Copied ${what}`),
        () => notify(`Could not copy ${what}`),
      );
    },
    [notify],
  );
  const open = useCallback(
    (url: string) => {
      openUrl(url).catch(() => notify("Could not open the browser"));
    },
    [notify],
  );

  const openDetail = (coin: string, detail: DetailTab = "overview") => {
    setCursor(coin);
    setDetailTab(detail);
    onSelect(coin);
  };
  const closeDetail = () => {
    onSelect(null);
    requestAnimationFrame(() => listRef.current?.focus({ preventScroll: true }));
  };

  // Opening a detail (click, Return, a clicked alert) moves focus into it.
  useEffect(() => {
    if (!selected) return;
    setCursor(selected);
    const el = detailRef.current?.querySelector<HTMLElement>("[data-markets-detail]");
    if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
  }, [selected]);

  // Keep the cursor row in view.
  useEffect(() => {
    if (!cursor) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-coin="${CSS.escape(cursor)}"]`);
    row?.scrollIntoView?.({ block: "nearest" });
  }, [cursor]);

  const runAction = (action: RowAction, coin: string) => {
    const row = byCoin.get(coin) ?? null;
    switch (action) {
      case "open":
        openDetail(coin);
        break;
      case "watch":
        onToggleWatch(coin);
        break;
      case "alert":
        onAddAlert?.(coin);
        break;
      case "ticker":
        setMenuBarTicker(coin).then(
          () => notify(`${coinLabel(coin)} is now the menu bar ticker`),
          (error: unknown) => notify(`Could not set the menu bar ticker: ${error instanceof Error ? error.message : String(error)}`),
        );
        break;
      case "copy-price":
        if (row?.price != null) copy(String(row.price), `${coinLabel(coin)} price`);
        break;
      case "copy-coin":
        copy(coin, coinLabel(coin));
        break;
      case "hyperliquid":
        open(hyperliquidUrl(coin));
        break;
      case "ask":
        onAskAgent?.(askAgentPrompt(row, coin));
        break;
    }
  };

  const openMenuFor = (coin: string) => {
    const anchor = selected
      ? detailRef.current?.querySelector<HTMLElement>(`[aria-label="Actions for ${CSS.escape(coinLabel(coin))}"]`)
      : listRef.current?.querySelector<HTMLElement>(`[data-coin="${CSS.escape(coin)}"]`);
    if (anchor) setMenu({ coin, anchor });
  };

  const switchTab = (delta: number) => {
    if (selected) setDetailTab((t) => cycle(DETAIL_TABS, t, delta));
    else {
      setTab((t) => cycle(LIST_TABS, t, delta));
    }
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (menu || event.defaultPrevented) return;
    const target = event.target;
    const typing = isTyping(target);
    const inSearch = target === searchRef.current;
    const control = isControl(target);
    const key = event.key;
    const mod = event.metaKey || event.ctrlKey;
    const done = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    const current = selected ?? cursor;

    if (mod && key.toLowerCase() === "k") {
      if (current) {
        done();
        openMenuFor(current);
      }
      return;
    }
    if (mod && key.toLowerCase() === "c") {
      const field = inSearch ? searchRef.current : null;
      const fieldSelection = !!field && field.selectionStart !== field.selectionEnd;
      if ((typing && !inSearch) || fieldSelection || (typeof window !== "undefined" && window.getSelection()?.toString())) return;
      const row = current ? byCoin.get(current) : null;
      if (row?.price != null) {
        done();
        copy(String(row.price), `${coinLabel(row.coin)} price`);
      }
      return;
    }
    if (mod || event.altKey) return;

    if (key === "Escape") {
      if (selected) {
        done();
        closeDetail();
      } else if (query) {
        done();
        setQuery("");
      } else if (cursor) {
        done();
        setCursor(null);
      }
      return;
    }
    if (key === "Tab" && (inSearch || !control)) {
      done();
      switchTab(event.shiftKey ? -1 : 1);
      return;
    }
    if (selected) {
      if ((key === "ArrowLeft" || key === "ArrowRight") && !control && !typing) {
        done();
        switchTab(key === "ArrowLeft" ? -1 : 1);
      } else if (key.toLowerCase() === "w" && !typing) {
        done();
        onToggleWatch(selected);
      }
      return;
    }
    // List mode.
    if (key === "/" && !typing) {
      done();
      searchRef.current?.focus();
      return;
    }
    if ((key === "ArrowLeft" || key === "ArrowRight") && !query && (inSearch || !control)) {
      done();
      switchTab(key === "ArrowLeft" ? -1 : 1);
      return;
    }
    const down = key === "ArrowDown" || (key === "j" && !typing);
    const up = key === "ArrowUp" || (key === "k" && !typing);
    if ((down || up) && (inSearch || !control || target === listRef.current)) {
      done();
      if (tab === "overview") setTab("all");
      setCursor((c) => moveCursor(ordered, c, down ? 1 : -1));
      listRef.current?.focus({ preventScroll: true });
      return;
    }
    if (key === "Enter" && (inSearch || !control) && !(target instanceof HTMLElement && target.getAttribute("role") === "tab")) {
      const coin = cursor ?? ordered[0]?.coin;
      if (coin) {
        done();
        openDetail(coin);
      }
      return;
    }
    if (key.toLowerCase() === "w" && !typing && cursor) {
      done();
      onToggleWatch(cursor);
      return;
    }
    // Typing on the list goes to the search field.
    if (!typing && !control && key.length === 1 && /\S/.test(key)) {
      done();
      setQuery((q) => q + key);
      searchRef.current?.focus();
    }
  };

  const onRowMenu = (event: ReactMouseEvent, coin: string) => {
    event.preventDefault();
    setCursor(coin);
    setMenu({ coin, x: event.clientX, y: event.clientY });
  };

  const selectedRow = selected ? byCoin.get(selected) ?? null : null;
  const menuCoin = menu?.coin ?? null;
  const missing = rows ? missingFromFeed(watchlist, rows) : [];
  const status = feed.status === "ready" ? updatedLabel(feed.fetchedAt, now) : "";

  return (
    <div ref={rootRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col" onKeyDown={onKeyDown} data-markets-keys>
      {selected ? (
        <div ref={detailRef} className="flex min-h-0 flex-1 flex-col">
          <MarketDetailPanel
            key={selected}
            coin={selected}
            watched={watchSet.has(selected)}
            onToggleWatch={() => onToggleWatch(selected)}
            tab={detailTab}
            onTab={setDetailTab}
            onBack={closeDetail}
            onOpenMenu={(anchor) => setMenu({ coin: selected, anchor })}
            onCopy={copy}
            onOpenUrl={open}
            listRow={selectedRow}
            cwd={cwd}
            tvOverride={tvOverrides?.[selected]}
          />
        </div>
      ) : (
        <>
          <div className="flex shrink-0 flex-col gap-2 border-b border-stroke px-4 pb-2 pt-3">
            <label className="flex h-8 items-center gap-2 rounded-lg bg-content/[0.06] px-2.5 text-[13px] focus-within:bg-content/[0.09]">
              <Search className="size-3.5 text-content/45" strokeWidth={1.75} />
              <input
                ref={searchRef}
                aria-label="Search markets"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  if (tab === "overview" && event.target.value) setTab("all");
                }}
                placeholder="Search Hyperliquid perps…  ( / )"
                className="min-w-0 flex-1 bg-transparent text-content outline-none placeholder:text-content/35"
              />
            </label>
            <div role="tablist" aria-label="Market lists" className="flex flex-wrap items-center gap-1">
              {LIST_TABS.map((id) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={tab === id}
                  tabIndex={tab === id ? 0 : -1}
                  onClick={() => setTab(id)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[13px] ${
                    tab === id ? "bg-content/12 text-content" : "text-content/55 hover:bg-content/8 hover:text-content"
                  }`}
                >
                  {LIST_TAB_LABELS[id]}
                  {id === "watchlist" && watchlist.length ? (
                    <span className="rounded-full bg-content/12 px-1.5 text-[11px] tabular-nums text-content/70" data-watch-count>
                      {watchlist.length}
                    </span>
                  ) : null}
                </button>
              ))}
              <span className="ml-auto text-[11px] text-content/40">Read-only public data · no trading</span>
            </div>
          </div>
          <div
            ref={listRef}
            tabIndex={-1}
            className="min-h-0 flex-1 overflow-y-auto outline-none"
            aria-activedescendant={cursor ? `market-row-${cursor}` : undefined}
          >
            {feed.status === "loading" ? (
              <div className="p-4">
                <Loading label="Loading live markets…" />
              </div>
            ) : feed.status === "unavailable" ? (
              <div className="p-4">
                <Unavailable message={feed.error} onRetry={retry} />
              </div>
            ) : tab === "overview" ? (
              <OverviewPanel
                rows={feed.data}
                watchlist={watchlist}
                status={status}
                onTab={setTab}
                onOpen={(coin) => openDetail(coin)}
              />
            ) : (
              <>
                {ordered.length ? (
                  <table className="w-full table-fixed text-[13px] tabular-nums" aria-label="Markets">
                    <colgroup>
                      <col />
                      <col className="w-[104px]" />
                      <col className="w-[84px]" />
                      <col className="w-[84px]" />
                      <col className="w-[84px]" />
                      <col className="w-[96px]" />
                      <col className="w-[72px]" />
                      <col className="w-[30px]" />
                    </colgroup>
                    <thead className="sticky top-0 z-10 bg-background-base">
                      <tr>
                        <th className={`${TYPE.header} px-4 py-2 text-left`}>Market</th>
                        <th className={`${TYPE.header} px-2 py-2 text-right`}>Price</th>
                        <th className={`${TYPE.header} px-2 py-2 text-right`}>24h</th>
                        <th className={`${TYPE.header} px-2 py-2 text-right`}>Open interest</th>
                        <th className={`${TYPE.header} px-2 py-2 text-right`}>Volume</th>
                        <th className={`${TYPE.header} px-2 py-2 text-right`} title="Shown only when funding departs from the 0.00125%/h baseline">
                          Funding
                        </th>
                        <th className={`${TYPE.header} px-2 py-2 text-right`}>24h trend</th>
                        <th />
                      </tr>
                    </thead>
                    {list.pinned.length ? (
                      <tbody data-section="watchlist">
                        <SectionHeader title="Watchlist" />
                        {list.pinned.map((row) => (
                          <Row
                            key={row.coin}
                            row={row}
                            watched
                            active={cursor === row.coin || menuCoin === row.coin}
                            spark={spark(row.coin)}
                            onOpen={() => openDetail(row.coin)}
                            onMenu={(event) => onRowMenu(event, row.coin)}
                            onToggleWatch={() => onToggleWatch(row.coin)}
                          />
                        ))}
                      </tbody>
                    ) : null}
                    {list.ranked.length ? (
                      <tbody data-section="ranked">
                        <SectionHeader
                          title={`${list.ranked.length}${list.total > list.ranked.length ? ` of ${list.total}` : ""} ${TAB_TITLE[tab]}${status ? ` · ${status}` : ""}`}
                        />
                        {list.ranked.map((row) => (
                          <Row
                            key={row.coin}
                            row={row}
                            watched={watchSet.has(row.coin)}
                            active={cursor === row.coin || menuCoin === row.coin}
                            spark={spark(row.coin)}
                            onOpen={() => openDetail(row.coin)}
                            onMenu={(event) => onRowMenu(event, row.coin)}
                            onToggleWatch={() => onToggleWatch(row.coin)}
                          />
                        ))}
                      </tbody>
                    ) : null}
                  </table>
                ) : (
                  <EmptyList tab={tab} query={query} watching={watchlist.length > 0} />
                )}
                {tab === "watchlist" && missing.length > 0 ? (
                  <div className="border-t border-stroke px-4 py-3 text-[12px] text-content/50">
                    Not in the live top {feed.data.length}: {missing.map(coinLabel).join(", ")}
                  </div>
                ) : null}
              </>
            )}
          </div>
        </>
      )}
      <div role="status" aria-live="polite" className="pointer-events-none absolute bottom-3 left-1/2 z-20 -translate-x-1/2">
        {notice ? <span className="rounded-md bg-content/90 px-2.5 py-1 text-[12px] text-background-base shadow-sm">{notice}</span> : null}
      </div>
      {menu ? (
        <ExplorerMenu
          {...("anchor" in menu ? { anchor: menu.anchor } : { x: menu.x, y: menu.y })}
          ariaLabel={`${coinLabel(menu.coin)} actions`}
          items={rowMenuItems(menu.coin, watchSet.has(menu.coin), byCoin.get(menu.coin)?.price != null).map((item) =>
            item.kind === "item" && item.id === "ticker"
              ? { ...item, description: `Show ${coinLabel(menu.coin)} first in the menu bar` }
              : item,
          )}
          onPick={(id) => {
            const coin = menu.coin;
            setMenu(null);
            runAction(id as RowAction, coin);
          }}
          onClose={() => {
            setMenu(null);
            requestAnimationFrame(() =>
              (selected ? detailRef.current?.querySelector<HTMLElement>("[data-markets-detail]") : listRef.current)?.focus({ preventScroll: true }),
            );
          }}
        />
      ) : null}
    </div>
  );
}

function SectionHeader({ title }: { title: string }) {
  return (
    <tr>
      <th colSpan={8} className="px-4 pb-1 pt-3 text-left text-[12px] font-normal text-content/50">
        {title}
      </th>
    </tr>
  );
}

function Row({
  row,
  watched,
  active,
  spark,
  onOpen,
  onMenu,
  onToggleWatch,
}: {
  row: MarketRow;
  watched: boolean;
  active: boolean;
  spark: number[] | null;
  onOpen: () => void;
  onMenu: (event: ReactMouseEvent) => void;
  onToggleWatch: () => void;
}) {
  const funding = showsFunding(row);
  return (
    <tr
      id={`market-row-${row.coin}`}
      data-coin={row.coin}
      aria-selected={active}
      onClick={onOpen}
      onContextMenu={onMenu}
      className={`group h-10 cursor-pointer ${active ? "bg-content/[0.09]" : "hover:bg-content/[0.05]"}`}
    >
      <td className="truncate px-4">
        <span className="flex min-w-0 items-center gap-2.5">
          <span aria-hidden className={`flex size-6 shrink-0 items-center justify-center rounded-full text-[11px] font-medium ${avatarClass(row.coin)}`}>
            {avatarLetter(row.coin)}
          </span>
          <button
            type="button"
            tabIndex={-1}
            aria-label={`Open ${coinLabel(row.coin)}`}
            onClick={(event) => {
              event.stopPropagation();
              onOpen();
            }}
            className="truncate text-[13px] text-content"
          >
            <TickerName coin={row.coin} />
          </button>
          <span className="shrink-0 text-[12px] text-content/45">{row.maxLeverage ? formatLeverage(row.maxLeverage) : "perp"}</span>
        </span>
      </td>
      <td className="px-2 text-right text-content">{formatPrice(row.price)}</td>
      <td className="px-2 text-right">
        {row.change24h === null ? (
          <span className="text-content/45">—</span>
        ) : (
          <span className={`${PILL_BASE} ${PILL[signTone(row.change24h)]}`}>{formatPercent(row.change24h)}</span>
        )}
      </td>
      <td className="px-2 text-right text-content/70">{formatUsd(row.openInterestUsd)}</td>
      <td className="px-2 text-right text-content/70">{formatUsd(row.volume24h)}</td>
      <td className="px-2 text-right">
        {funding ? (
          <span className={`${PILL_BASE} ${PILL[fundingTone(row.funding)]}`} title={`${formatFundingRate(row.funding)} hourly`} data-funding-apr>
            {formatFundingApr(row.funding)}
          </span>
        ) : null}
      </td>
      <td className="px-2 text-right">
        <span className="inline-flex justify-end">
          <Sparkline closes={spark} />
        </span>
      </td>
      <td className="pr-2">
        <button
          type="button"
          tabIndex={-1}
          aria-label={watched ? `Remove ${coinLabel(row.coin)} from watchlist` : `Add ${coinLabel(row.coin)} to watchlist`}
          aria-pressed={watched}
          onClick={(event) => {
            event.stopPropagation();
            onToggleWatch();
          }}
          className={watched ? TONE_TEXT.warn : "text-content/25 opacity-0 hover:text-content/60 group-hover:opacity-100 focus:opacity-100"}
        >
          <Star className="size-3.5" strokeWidth={1.75} />
        </button>
      </td>
    </tr>
  );
}

function EmptyList({ tab, query, watching }: { tab: ListTab; query: string; watching: boolean }) {
  const q = query.trim();
  const [title, description] = q
    ? ["No matching markets", `Nothing ${tab === "all" ? "" : `in ${LIST_TAB_LABELS[tab]} `}matches “${q}”. Try a ticker such as BTC or HYPE.`]
    : tab === "watchlist"
      ? watching
        ? ["No watched market is in the live list", ""]
        : ["No watched markets", "Use “Add to watchlist” (W) on any market to pin it here."]
      : tab === "funding"
        ? ["Funding is at the baseline everywhere", "Every perp pays the +0.0013%/h baseline right now."]
        : [tab === "gainers" ? "No gainers right now" : tab === "losers" ? "No losers right now" : "No markets", ""];
  return (
    <div className="px-4 py-6">
      <div className="text-[13px] text-content">{title}</div>
      {description ? <div className="mt-1 text-[12px] text-content/50">{description}</div> : null}
    </div>
  );
}

function OverviewPanel({
  rows,
  watchlist,
  status,
  onTab,
  onOpen,
}: {
  rows: MarketRow[];
  watchlist: readonly string[];
  status: string;
  onTab: (tab: ListTab) => void;
  onOpen: (coin: string) => void;
}) {
  const tiles = overviewTiles(rows);
  const strip = fundingStrip(rows, watchlist);
  const movers = topMovers(rows);
  const axis = symmetricAxis(movers.map((r) => (r.change24h ?? 0) * 100));
  const stripX = (v: number) => ((v - strip.min) / (strip.max - strip.min)) * 100;
  return (
    <div className="flex flex-col gap-6 p-4" data-markets-overview>
      <section className="flex flex-col gap-2">
        <div className="flex items-baseline gap-2">
          <h3 className={TYPE.sectionTitle}>Market</h3>
          <span className="text-[12px] text-content/45">All listed perps · public data{status ? ` · ${status}` : ""}</span>
        </div>
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          {tiles.map((t) => {
            const body = (
              <>
                <span className={TYPE.label}>{t.label}</span>
                <span className="flex items-baseline gap-1">
                  <span className={`${TYPE.hero} ${t.tone ? TONE_TEXT[t.tone] : "text-content"}`}>{t.value}</span>
                  {t.denominator ? <span className="text-[20px] text-content/40">{t.denominator}</span> : null}
                </span>
                {t.detail ? <span className="text-[12px] text-content/45">{t.detail}</span> : null}
              </>
            );
            const cls = "flex flex-col items-start gap-1 rounded-lg bg-content/[0.05] px-3 py-3 text-left";
            return t.tab ? (
              <button key={t.id} type="button" data-overview-tile={t.id} onClick={() => onTab(t.tab as ListTab)} className={`${cls} hover:bg-content/[0.08]`}>
                {body}
              </button>
            ) : (
              <div key={t.id} data-overview-tile={t.id} className={cls}>
                {body}
              </div>
            );
          })}
        </div>
      </section>

      <section className="flex flex-col gap-2" aria-label="Funding across perps">
        <div className="flex flex-wrap items-baseline gap-2">
          <h3 className={TYPE.sectionTitle}>Funding across perps</h3>
          <span className="text-[12px] text-content/45">
            {strip.total} perps · {strip.atBaseline} at the baseline · {strip.crowded} above {CROWDED_APR}% APR · {strip.negative} negative
          </span>
        </div>
        <div className="flex flex-col gap-1">
          {strip.rows.map((row) => (
            <div key={row.label} className="flex items-center gap-3">
              <span className="w-12 shrink-0 text-right text-[11px] text-content/45">{row.label}</span>
              <div className="relative h-6 flex-1">
                <span aria-hidden className={`absolute inset-y-0 ${TONE_BG.warn} opacity-10`} style={{ left: `${stripX(CROWDED_APR)}%`, right: 0 }} />
                <span aria-hidden className="absolute inset-y-0 border-l border-dashed border-content/30" style={{ left: `${stripX(BASELINE_APR)}%` }} />
                {row.points.map((p) => (
                  <span
                    key={p.coin}
                    title={`${coinLabel(p.coin)} ${p.apr.toFixed(1)}% APR`}
                    className={`absolute top-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full ${TONE_BG[p.tone]} ${p.watched ? "ring-2 ring-content/70" : "opacity-80"}`}
                    style={{ left: `${stripX(p.x)}%` }}
                  />
                ))}
              </div>
            </div>
          ))}
          <div className="flex gap-3">
            <span className="w-12 shrink-0" />
            <div className="relative h-4 flex-1 text-[11px] text-content/45">
              {strip.ticks.map((tick) => (
                <span key={tick} className="absolute -translate-x-1/2 tabular-nums" style={{ left: `${stripX(tick)}%` }}>
                  {tick}%
                </span>
              ))}
            </div>
          </div>
        </div>
        <div className={TYPE.caption}>
          1 dot = 1 perp off the baseline, funding as APR, rows by open interest · band: crowded longs above {CROWDED_APR}% · dashed: the 0.00125%/h baseline (≈ 11%)
          {watchlist.length ? " · ringed: your watchlist" : ""}
          {strip.clipped ? ` · beyond ${strip.min}…${strip.max}% at the edge` : ""}
        </div>
      </section>

      <section className="flex flex-col gap-2" aria-label="Top movers">
        <div className="flex items-baseline gap-2">
          <h3 className={TYPE.sectionTitle}>Top movers</h3>
          <span className="text-[12px] text-content/45">
            {movers.length ? "Biggest 24h moves among perps with ≥ $1M volume" : "No perp moved with real volume."}
          </span>
        </div>
        <div className="flex flex-col">
          {movers.map((r) => {
            const pct = (r.change24h ?? 0) * 100;
            const x = 50 + (Math.max(-axis, Math.min(axis, pct)) / axis) * 50;
            const tone = signTone(r.change24h);
            return (
              <button
                key={r.coin}
                type="button"
                data-mover={r.coin}
                onClick={() => onOpen(r.coin)}
                className="flex h-9 items-center gap-3 rounded-md px-1 text-left hover:bg-content/[0.05]"
              >
                <TickerName coin={r.coin} className="w-24 shrink-0 text-[13px] text-content" />
                <span className={`${PILL_BASE} ${PILL[tone]} w-16 shrink-0 justify-end`}>{formatPercent(r.change24h, 1)}</span>
                <span className="relative h-full flex-1">
                  <span aria-hidden className="absolute inset-x-0 top-1/2 h-px bg-content/10" />
                  <span
                    aria-hidden
                    className={`absolute top-1/2 h-0.5 -translate-y-1/2 ${TONE_BG[tone]}`}
                    style={{ left: `${Math.min(50, x)}%`, width: `${Math.abs(x - 50)}%` }}
                  />
                  <span aria-hidden className="absolute left-1/2 top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-content/50 bg-background-base" />
                  <span aria-hidden className={`absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ${TONE_BG[tone]}`} style={{ left: `${x}%` }} />
                </span>
              </button>
            );
          })}
        </div>
        {movers.length ? (
          <div className={`${TYPE.caption} flex justify-between`}>
            <span>−{axis}%</span>
            <span>Ring: the 24h open · dot: now</span>
            <span>+{axis}%</span>
          </div>
        ) : null}
      </section>
    </div>
  );
}

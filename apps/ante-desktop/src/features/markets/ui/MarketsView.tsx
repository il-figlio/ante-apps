import { openUrl } from "@tauri-apps/plugin-opener";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { OverlayNav } from "../../../app/shell/titlebar/TitleBar";
import { WindowControls } from "../../../app/shell/titlebar/WindowControls";
import { IS_MAC } from "../../../platform/tauri/platform";
import { ChartCandlestick } from "../../../shared/ui/icons";
import { syncMenuBarCoins } from "../model/marketsBridge";
import type { MarketRow } from "../model/marketsFeeds";
import { loadWatchlist, saveWatchlist } from "../model/marketsStore";
import {
  EMPTY_WATCHLIST,
  hlCoinsOf,
  loadProjectWatchlist,
  menuBarCoins,
  saveProjectWatchlist,
  tickersOf,
  setHl,
  subscribeProjectWatchlist,
  type WatchItem,
  type Watchlist,
} from "../model/tickers";
import { AlertsTab } from "./AlertsTab";
import { DashboardsTab } from "./DashboardsTab";
import { MarketsTab } from "./MarketsTab";
import { TickerStrip } from "./TickerStrip";
import { WatchlistRail } from "./WatchlistRail";
import { StrategiesTab } from "./StrategiesTab";
import { Unavailable } from "./widgets";
import { useMarketsGate } from "./useMarketsGate";
import { MarketsActiveContext } from "./useLiveFeed";
import { clearSparklines, useSparklines } from "./useSparklines";

const TABS = [
  { id: "markets", label: "Markets" },
  { id: "strategies", label: "Strategies" },
  { id: "dashboards", label: "Dashboards" },
  { id: "alerts", label: "Alerts" },
] as const;
type TabId = (typeof TABS)[number]["id"];

/** Where a clicked alert notification asks the view to go; `token` changes per click. */
export type MarketsFocus = { coin: string | null; address: string | null; token: number };

type Props = {
  tabbed?: boolean;
  besideRail?: boolean;
  compactRail?: boolean;
  /** Project the dashboards belong to. */
  cwd?: string;
  /** False while the view is a hidden app tab: polling pauses. */
  active?: boolean;
  onClose: () => void;
  onToggleSidebar?: () => void;
  /** Opens a new chat with `prompt` in the composer, unsent. */
  onAskAgent: (prompt: string) => void;
  focus?: MarketsFocus | null;
};

export function MarketsView({
  tabbed = false,
  besideRail = false,
  compactRail = false,
  cwd = "",
  active = true,
  onClose,
  onToggleSidebar,
  onAskAgent,
  focus = null,
}: Props) {
  const [tab, setTab] = useState<TabId>("markets");
  const [selected, setSelected] = useState<string | null>(null);
  const [focusAddress, setFocusAddress] = useState<string | null>(null);
  // A clicked alert opens the coin's detail, or the Alerts tab for an address.
  useEffect(() => {
    if (!focus) return;
    if (focus.coin) {
      setTab("markets");
      setSelected(focus.coin);
    } else if (focus.address) {
      setTab("alerts");
      setFocusAddress(focus.address);
    }
  }, [focus?.token]); // eslint-disable-line react-hooks/exhaustive-deps
  const [alertCoin, setAlertCoin] = useState<string | null>(null);
  // Sparklines live in memory for as long as the view does.
  useEffect(() => clearSparklines, []);
  const [watch, setWatch] = useState<WatchState>(() => readWatch(cwd));
  const watchRef = useRef(watch);
  watchRef.current = watch;
  const firstCwd = useRef(cwd);
  // Each project has its own watchlist.
  useEffect(() => {
    if (firstCwd.current === cwd) return;
    firstCwd.current = cwd;
    setWatch(readWatch(cwd));
  }, [cwd]);
  // An agent or another window changed the list.
  useEffect(
    () =>
      subscribeProjectWatchlist(cwd, () => {
        const next = readWatch(cwd);
        // Unreadable: keep what is shown.
        if (!next.locked) setWatch(next);
      }),
    [cwd],
  );
  const items = watch.watchlist.items;
  const watchlist = useMemo(() => hlCoinsOf(items), [items]);
  const tickers = useMemo(() => tickersOf(items), [items]);
  const tvOverrides = useMemo(
    () => Object.fromEntries(items.flatMap((item) => (item.source === "hyperliquid" && item.tv ? [[item.symbol, item.tv]] : []))),
    [items],
  );
  const gate = useMarketsGate();
  const [railOpen, setRailOpen] = useState(false);
  const [liveRows, setLiveRows] = useState<MarketRow[] | null>(null);
  const onRows = useCallback((rows: MarketRow[] | null) => setLiveRows(rows), []);
  const openLink = useCallback((url: string) => {
    openUrl(url).catch(() => undefined);
  }, []);

  /** One place a watchlist changes: state, project storage, the old coin list (agent actions) and the menu bar. */
  const commit = useCallback((change: (list: Watchlist) => Watchlist) => {
    const stored = readWatch(cwd);
    if (stored.locked) {
      setWatch({ ...stored, watchlist: change(watchRef.current.watchlist) });
      return;
    }
    const current = stored.watchlist;
    const next = change(current);
    const saved = saveProjectWatchlist(cwd, next);
    setWatch({ watchlist: next, problem: saved.ok ? null : saved.error, locked: false });
    saveWatchlist(hlCoinsOf(next.items));
    const before = menuBarCoins(current.items).join(",");
    const after = menuBarCoins(next.items);
    if (next.menuBar && after.length && (after.join(",") !== before || !current.menuBar)) {
      syncMenuBarCoins(after).catch(() => undefined);
    }
  }, [cwd]);
  const onItems = useCallback(
    (change: (items: readonly WatchItem[]) => WatchItem[]) => commit((list) => ({ ...list, items: change(list.items) })),
    [commit],
  );
  const onToggleWatch = useCallback(
    (coin: string) => onItems((stored) => setHl(stored, coin, !watchlist.includes(coin))),
    [onItems, watchlist],
  );
  const openFromStrip = useCallback((coin: string) => {
    setTab("markets");
    setSelected(coin);
  }, []);

  return (
    <MarketsActiveContext.Provider value={active}>
      <div
        role="region"
        aria-label="Markets"
        data-app-markets
        className="flex min-h-0 min-w-0 flex-1 flex-col text-content"
      >
        {!tabbed ? (
          <div
            data-app-view-header
            className="flex h-10 shrink-0 select-none items-center border-b border-stroke"
            data-tauri-drag-region="deep"
          >
            {IS_MAC && compactRail ? <div className="w-4 shrink-0" /> : null}
            {IS_MAC && !besideRail ? (
              <div className="w-[78px] shrink-0" />
            ) : null}
            {besideRail ? null : (
              <OverlayNav onBack={onClose} onToggleSidebar={onToggleSidebar} />
            )}
            <div className="flex min-w-0 flex-1 items-center gap-2 px-3 text-[13px]">
              <ChartCandlestick
                className="size-3.5 shrink-0 text-content/45"
                strokeWidth={1.75}
              />
              <span className="min-w-0 truncate text-content">Markets</span>
            </div>
            {IS_MAC ? null : <WindowControls />}
          </div>
        ) : null}
        {gate.state === "enabled" ? (
          <>
            <div
              role="tablist"
              aria-label="Markets sections"
              className="flex shrink-0 gap-4 border-b border-stroke px-4"
            >
              {TABS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === item.id}
                  onClick={() => {
                    setTab(item.id);
                    setAlertCoin(null);
                  }}
                  className={`-mb-px border-b-2 py-2 text-[12px] ${
                    tab === item.id
                      ? "border-content text-content"
                      : "border-transparent text-content/55 hover:text-content"
                  }`}
                >
                  {item.label}
                </button>
              ))}
              <span className="ml-auto self-center text-[10px] text-content/40">
                Read-only public data · no trading
              </span>
            </div>
            <StripHost
              tickers={tickers}
              rows={liveRows}
              selected={selected}
              sparksEnabled={tab !== "markets" || !!selected}
              onOpen={openFromStrip}
              onOpenUrl={openLink}
              railOpen={railOpen}
              onToggleRail={() => setRailOpen((open) => !open)}
            />
            <div className="flex min-h-0 flex-1">
            <div
              role="tabpanel"
              aria-label={tab}
              className="flex min-h-0 min-w-0 flex-1 flex-col"
            >
              {tab === "markets" ? (
                <MarketsTab
                  watchlist={watchlist}
                  onToggleWatch={onToggleWatch}
                  selected={selected}
                  onSelect={setSelected}
                  onAddAlert={(coin) => {
                    setAlertCoin(coin);
                    setTab("alerts");
                  }}
                  onAskAgent={onAskAgent}
                  cwd={cwd}
                  tvOverrides={tvOverrides}
                  onRows={onRows}
                />
              ) : tab === "strategies" ? (
                <StrategiesTab onAskAgent={onAskAgent} />
              ) : tab === "alerts" ? (
                <AlertsTab key={alertCoin ?? ""} defaultCoin={alertCoin ?? selected} focusAddress={focusAddress} startDraft={alertCoin !== null} />
              ) : (
                <DashboardsTab key={cwd} cwd={cwd} watchlist={watchlist} />
              )}
            </div>
            {railOpen && tab === "markets" ? (
              <WatchlistRail
                items={items}
                menuBar={watch.watchlist.menuBar}
                problem={watch.problem}
                onItems={onItems}
                onMenuBar={(value) => commit((list) => ({ ...list, menuBar: value }))}
                onOpen={openFromStrip}
                onOpenUrl={openLink}
              />
            ) : null}
            </div>
          </>
        ) : gate.state === "checking" ? (
          <div className="p-6 text-[12px] text-content/50">
            Checking the markets connection…
          </div>
        ) : (
          <div className="max-w-md p-6">
            <Unavailable message={gate.reason} />
            <p className="mt-3 text-[12px] text-content/55">
              Markets uses the local <code>ante-markets</code> MCP server. Use
              Settings › Markets › "Use bundled ante-markets", or add it under{" "}
              <code>mcp_servers</code> in Ante's settings, then return to this
              view.
            </p>
          </div>
        )}
      </div>
    </MarketsActiveContext.Provider>
  );
}

type WatchState = { watchlist: Watchlist; problem: string | null; /** Stored data is unreadable: it is not overwritten. */ locked: boolean };

function readWatch(cwd: string): WatchState {
  const loaded = loadProjectWatchlist(cwd, loadWatchlist());
  return loaded.status === "ok"
    ? { watchlist: loaded.watchlist, problem: null, locked: false }
    : { watchlist: EMPTY_WATCHLIST, problem: `${loaded.error} Changes are not saved.`, locked: true };
}

/** The strip inside the provider, so its sparklines follow the view's active state. */
function StripHost({
  tickers,
  rows,
  selected,
  sparksEnabled,
  ...rest
}: {
  tickers: ReturnType<typeof tickersOf>;
  rows: MarketRow[] | null;
  selected: string | null;
  sparksEnabled: boolean;
  onOpen: (coin: string) => void;
  onOpenUrl: (url: string) => void;
  railOpen: boolean;
  onToggleRail: () => void;
}) {
  const coins = useMemo(
    () => tickers.filter((t) => t.source === "hyperliquid" && t.market !== "spot").map((t) => t.symbol).slice(0, 12),
    [tickers],
  );
  const spark = useSparklines(coins, sparksEnabled);
  return <TickerStrip tickers={tickers} rows={rows} spark={spark} selected={selected} {...rest} />;
}

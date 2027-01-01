import type { ExplorerMenuItem } from "../../files/ui/ExplorerMenu";
import { changeMenuBar } from "../../menubar/model/menubar";
import type { MarketRow } from "../model/marketsFeeds";
import { formatFundingApr, formatPercent, formatPrice } from "../model/marketsFormat";
import { coinLabel, hlTicker } from "../model/tickers";

/** The eight row actions (PRD I-2), in menu order. */
export const ROW_ACTIONS = [
  "open",
  "watch",
  "alert",
  "ticker",
  "copy-price",
  "copy-coin",
  "hyperliquid",
  "ask",
] as const;
export type RowAction = (typeof ROW_ACTIONS)[number];

export function rowMenuItems(coin: string, watched: boolean, hasPrice: boolean): ExplorerMenuItem[] {
  return [
    { kind: "item", id: "open", label: "Open details", shortcut: "↩" },
    { kind: "item", id: "watch", label: watched ? "Remove from watchlist" : "Add to watchlist", shortcut: "W" },
    { kind: "item", id: "alert", label: "Add alert…" },
    { kind: "item", id: "ticker", label: "Set as menu bar ticker", description: `Show ${coinLabel(coin)} first in the menu bar` },
    { kind: "sep" },
    { kind: "item", id: "copy-price", label: "Copy price", shortcut: "⌘C", disabled: !hasPrice },
    { kind: "item", id: "copy-coin", label: "Copy coin" },
    { kind: "sep" },
    { kind: "item", id: "hyperliquid", label: "Open on Hyperliquid" },
    { kind: "item", id: "ask", label: "Ask agent about this market" },
  ];
}

/** Shows `coin` first in the menu bar's title. */
export async function setMenuBarTicker(coin: string): Promise<void> {
  await changeMenuBar({ kind: "tickerCoin", coin });
}

/**
 * A draft prompt for a new chat; it is not sent. The market reads by its label
 * (`TSLA`, `PEPE ×1000`), never a raw `xyz:` / `kPEPE` name; for builder and k
 * markets the agent is told to find the exact market with `hl_search`.
 */
export function askAgentPrompt(row: Pick<MarketRow, "coin" | "price" | "change24h" | "funding"> | null, coin: string): string {
  const label = coinLabel(coin);
  const venue = hlTicker(coin)?.venue;
  const named = venue ? `${label} market (builder venue ${venue})` : `${label} perpetual market`;
  const facts = row
    ? ` It trades at ${formatPrice(row.price)} (${formatPercent(row.change24h)} over 24h) with funding at ${formatFundingApr(row.funding)} APR.`
    : "";
  const find =
    label === coin
      ? `(hl_market for ${coin})`
      : `(hl_search for ${label}, then hl_market with the coin it returns)`;
  return `Tell me about the Hyperliquid ${named}.${facts} Use the ante-markets tools ${find} for live data; this is read-only research, do not trade.`;
}

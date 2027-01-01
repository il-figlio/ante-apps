/**
 * Number and label formats for the Markets view, following Ante Spotlight
 * (`apps/ante-spotlight/host/src/hyperliquid.mjs:124-181` and
 * `host/src/ext/hyperliquid-markets.mjs`). One module so the list, the detail
 * tabs, the chart and the alerts agree. A missing number is always "—", never 0.
 */

import { assetOf } from "./tickers";

export const DASH = "—";

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

// ─── Funding baseline ────────────────────────────────────────────────────────
// Hyperliquid funding is premium + clamp(interest − premium, ±0.05%) with a
// fixed interest of 0.01% per 8 h, so a calm market pays 0.00125%/h (≈ 11% APR).
export const FUNDING_BASELINE = 0.0000125;
/** Funding is notable when it is at least this far from the baseline per hour, or negative. */
export const FUNDING_NOTABLE_DELTA = 0.00001;
export const HOURS_PER_YEAR = 24 * 365;
/** Funding at or above this APR (%) counts as crowded longs. */
export const CROWDED_APR = 50;

export const aprOf = (rate: number) => rate * HOURS_PER_YEAR * 100;
export const BASELINE_APR = Math.round(aprOf(FUNDING_BASELINE) * 100) / 100;

export const isFundingNotable = (rate: number | null | undefined): rate is number =>
  finite(rate) && (rate < 0 || Math.abs(rate - FUNDING_BASELINE) >= FUNDING_NOTABLE_DELTA - 1e-12);

export type FundingRegime = "crowded-long" | "shorts-pay" | "low" | "baseline";
export function fundingRegime(rate: number | null | undefined): FundingRegime | null {
  if (!finite(rate)) return null;
  if (rate < 0) return "shorts-pay";
  if (!isFundingNotable(rate)) return "baseline";
  return rate > FUNDING_BASELINE ? "crowded-long" : "low";
}

// ─── Tones ───────────────────────────────────────────────────────────────────
export type Tone = "up" | "down" | "warn" | "info" | "muted";

export const signTone = (n: number | null | undefined): Tone =>
  !finite(n) || n === 0 ? "muted" : n > 0 ? "up" : "down";

/** Warn when longs are crowded, info (blue) when shorts pay. */
export function fundingTone(rate: number | null | undefined): Tone {
  const regime = fundingRegime(rate);
  return regime === "crowded-long" ? "warn" : regime === "shorts-pay" ? "info" : "muted";
}

/** "3.4× base", "baseline", "shorts pay"; null without a rate. */
export function fundingDelta(rate: number | null | undefined): { text: string; tone: Tone } | null {
  if (!finite(rate)) return null;
  if (!isFundingNotable(rate)) return { text: "baseline", tone: "muted" };
  if (rate < 0) return { text: "shorts pay", tone: "info" };
  return { text: `${(rate / FUNDING_BASELINE).toFixed(1)}× base`, tone: fundingTone(rate) };
}

/** First and last of a series: up, down or flat. */
export const direction = (values: readonly number[]): Tone =>
  values.length < 2 || values[0] === values[values.length - 1]
    ? "muted"
    : values[values.length - 1] > values[0]
      ? "up"
      : "down";

// ─── Numbers ─────────────────────────────────────────────────────────────────
/** ≥ 1e5: 0 dp; ≥ 1e3: 1 dp; ≥ 1: 2 dp; below 1: 4 significant figures. */
export function formatPrice(n: number | null | undefined): string {
  if (!finite(n)) return DASH;
  const a = Math.abs(n);
  if (a >= 1e5) return n.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (a >= 1e3) return n.toLocaleString("en-US", { maximumFractionDigits: 1 });
  if (a >= 1) return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return a === 0 ? "0" : Number(n.toPrecision(4)).toString();
}

/** A signed fraction as a percentage: 0.0123 → "+1.23%". */
export function formatPercent(fraction: number | null | undefined, digits = 2): string {
  if (!finite(fraction)) return DASH;
  const text = (fraction * 100).toFixed(digits);
  const negativeZero = /^-0(\.0+)?$/.test(text);
  return `${fraction >= 0 || negativeZero ? "+" : ""}${negativeZero ? text.slice(1) : text}%`;
}

/** Unsigned share as a whole percentage: 0.42 → "42%". */
export const formatShare = (fraction: number | null | undefined, digits = 0): string =>
  finite(fraction) ? `${(fraction * 100).toFixed(digits)}%` : DASH;

/** Dollars: B and M with 2 dp, K with 1 dp, below that 2 dp. */
export function formatUsd(n: number | null | undefined): string {
  if (!finite(n)) return DASH;
  const a = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (a >= 1e9) return `${sign}$${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `${sign}$${(a / 1e3).toFixed(1)}K`;
  return `${sign}$${a.toFixed(2)}`;
}

export const formatSignedUsd = (n: number | null | undefined): string =>
  finite(n) ? `${n > 0 ? "+" : ""}${formatUsd(n)}` : DASH;

/** Hourly funding rate: "+0.0013%/h". */
export function formatFundingRate(rate: number | null | undefined): string {
  if (!finite(rate)) return DASH;
  return `${rate >= 0 ? "+" : ""}${(rate * 100).toFixed(4)}%/h`;
}

/** Annualised funding (rate × 8760): 0 dp at ≥ 9.95%, else 1 dp. "+11%", "+0.4%". */
export function formatFundingApr(rate: number | null | undefined): string {
  if (!finite(rate)) return DASH;
  if (rate === 0) return "0%";
  const apr = aprOf(rate);
  const text = apr.toFixed(Math.abs(apr) >= 9.95 ? 0 : 1);
  if (/^-0(\.0)?$/.test(text)) return `${text.slice(1)}%`;
  return `${apr >= 0 ? "+" : ""}${text}%`;
}

/** A size in coins: up to 4 decimals (1 at ≥ 1000), grouped. */
export const formatAmount = (n: number | null | undefined): string =>
  finite(n) ? n.toLocaleString("en-US", { maximumFractionDigits: Math.abs(n) >= 1000 ? 1 : 4 }) : DASH;

/** Decimals that tell every price apart (5 significant figures on Hyperliquid), at most 6. */
export function tickDecimals(prices: readonly number[]): number {
  let d = 0;
  for (const px of prices) {
    if (!finite(px)) continue;
    let k = 0;
    while (k < 6 && Number(px.toFixed(k)) !== px) k++;
    d = Math.max(d, k);
  }
  return d;
}

/** A book or tape price at a fixed number of decimals, grouped. */
export const formatTickPrice = (px: number | null | undefined, decimals: number): string =>
  finite(px) ? px.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals }) : DASH;

export const formatLeverage = (n: number | null | undefined): string => (finite(n) && n > 0 ? `${n}×` : DASH);

// ─── Time ────────────────────────────────────────────────────────────────────
/** Local "HH:MM:SS". */
export const clock = (ms: number | null | undefined): string =>
  finite(ms) && ms > 0 ? new Date(ms).toLocaleTimeString("en-GB", { hour12: false }) : DASH;

/** Local "HH:MM". */
export const hourMinute = (ms: number): string =>
  new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });

export function ago(ms: number): string {
  if (!finite(ms)) return "";
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
}

// ─── Links (opened in the default browser through the existing opener) ───────
export const hyperliquidUrl = (coin: string) => `https://app.hyperliquid.xyz/trade/${encodeURIComponent(coin)}`;

/** TradingView links live in `tickers.ts` (`tvSymbolFor`); there is no guessing here. */

/** Letter avatar text: the asset's first letter, ignoring a `dex:` and a k prefix. */
export function avatarLetter(coin: string): string {
  return (assetOf(coin)[0] ?? "?").toUpperCase();
}

import { describe, expect, it } from "vitest";
import {
  avatarLetter,
  direction,
  formatAmount,
  formatFundingApr,
  formatFundingRate,
  formatPercent,
  formatPrice,
  formatTickPrice,
  formatUsd,
  fundingDelta,
  fundingRegime,
  fundingTone,
  hyperliquidUrl,
  isFundingNotable,
  signTone,
  tickDecimals,
} from "./marketsFormat";
import { tvSymbolFor } from "./tickers";

describe("price (Spotlight rules)", () => {
  it("≥1e5 0 dp, ≥1e3 1 dp, ≥1 2 dp, <1 4 significant figures", () => {
    expect(formatPrice(104523.7)).toBe("104,524");
    expect(formatPrice(3412.36)).toBe("3,412.4");
    expect(formatPrice(3412)).toBe("3,412");
    expect(formatPrice(24.5)).toBe("24.50");
    expect(formatPrice(1)).toBe("1.00");
    expect(formatPrice(0.0123456)).toBe("0.01235");
    expect(formatPrice(0.5)).toBe("0.5");
    expect(formatPrice(0)).toBe("0");
  });
  it("shows a dash, never zero, for missing numbers", () => {
    for (const fmt of [formatPrice, formatPercent, formatUsd, formatFundingApr, formatFundingRate, formatAmount]) {
      expect(fmt(null)).toBe("—");
      expect(fmt(Number.NaN)).toBe("—");
    }
  });
});

describe("usd and change", () => {
  it("B/M 2 dp, K 1 dp", () => {
    expect(formatUsd(2.345e9)).toBe("$2.35B");
    expect(formatUsd(12_345_678)).toBe("$12.35M");
    expect(formatUsd(45_670)).toBe("$45.7K");
    expect(formatUsd(-40_000)).toBe("-$40.0K");
    expect(formatUsd(12.5)).toBe("$12.50");
  });
  it("change is signed with 2 dp", () => {
    expect(formatPercent(0.0123)).toBe("+1.23%");
    expect(formatPercent(-0.5)).toBe("-50.00%");
    expect(formatPercent(0)).toBe("+0.00%");
    expect(formatPercent(-0.000001)).toBe("+0.00%");
  });
});

describe("funding", () => {
  it("APR is rate × 8760: 0 dp at ≥ 9.95%, else 1 dp", () => {
    expect(formatFundingApr(0.0000125)).toBe("+11%");
    expect(formatFundingApr(0.0000005)).toBe("+0.4%");
    expect(formatFundingApr(-0.0001)).toBe("-88%");
    expect(formatFundingApr(0.0000113)).toBe("+9.9%");
    expect(formatFundingApr(0)).toBe("0%");
  });
  it("hourly rate for the tooltip", () => {
    expect(formatFundingRate(0.0000125)).toBe("+0.0013%/h");
    expect(formatFundingRate(-0.0001)).toBe("-0.0100%/h");
  });
  it("is notable off the baseline or when negative", () => {
    expect(isFundingNotable(0.0000125)).toBe(false);
    expect(isFundingNotable(0.0000225)).toBe(true);
    expect(isFundingNotable(0.0000025)).toBe(true);
    expect(isFundingNotable(-0.0000001)).toBe(true);
  });
  it("regime, tone and delta pill", () => {
    expect(fundingRegime(0.0001)).toBe("crowded-long");
    expect(fundingRegime(-0.00001)).toBe("shorts-pay");
    expect(fundingRegime(0.000001)).toBe("low");
    expect(fundingRegime(0.0000125)).toBe("baseline");
    expect(fundingTone(0.0001)).toBe("warn");
    expect(fundingTone(-0.00001)).toBe("info");
    expect(fundingTone(0.0000125)).toBe("muted");
    expect(fundingDelta(0.0000425)).toEqual({ text: "3.4× base", tone: "warn" });
    expect(fundingDelta(0.0000125)).toEqual({ text: "baseline", tone: "muted" });
    expect(fundingDelta(-0.00001)).toEqual({ text: "shorts pay", tone: "info" });
    expect(fundingDelta(null)).toBeNull();
  });
});

describe("tones and ticks", () => {
  it("sign and direction", () => {
    expect(signTone(0.1)).toBe("up");
    expect(signTone(-0.1)).toBe("down");
    expect(signTone(0)).toBe("muted");
    expect(signTone(null)).toBe("muted");
    expect(direction([1, 2, 3])).toBe("up");
    expect(direction([3, 1])).toBe("down");
    expect(direction([1])).toBe("muted");
  });
  it("tick decimals tell every price apart", () => {
    expect(tickDecimals([104520, 104521])).toBe(0);
    expect(tickDecimals([3412.5, 3412.6])).toBe(1);
    expect(tickDecimals([0.012345])).toBe(6);
    expect(formatTickPrice(3412.5, 2)).toBe("3,412.50");
  });
});

describe("links and avatars", () => {
  it("builds outbound links", () => {
    expect(hyperliquidUrl("BTC")).toBe("https://app.hyperliquid.xyz/trade/BTC");
    // TradingView links are tickers.ts's job and never guess.
    expect(tvSymbolFor("BTC").url).toBe("https://www.tradingview.com/chart/?symbol=BINANCE%3ABTCUSDT.P");
    expect(tvSymbolFor("xyz:TSLA").url).toBe("https://www.tradingview.com/chart/?symbol=NASDAQ%3ATSLA");
  });
  it("letter avatars skip dex and k prefixes", () => {
    expect(avatarLetter("BTC")).toBe("B");
    expect(avatarLetter("kPEPE")).toBe("P");
    expect(avatarLetter("xyz:TSLA")).toBe("T");
  });
});

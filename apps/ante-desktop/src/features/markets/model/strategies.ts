import type { SignalsResult, Simulation } from "./marketsFeeds";
import { isCoin } from "./marketsFeeds";
import { knownBuilderDexes, parseHlCoin } from "./tickers";

/** Grid parameters mirror the MCP server's `validateGrid` ranges. */
export type GridParams = {
  market: string;
  rangePct: number;
  levels: number;
  spacing: "arithmetic" | "geometric";
  allocationPct: number;
  lossLimitPct: number;
  participationPct: number;
  queueAheadPct: number;
};

export const DEFAULT_GRID: GridParams = {
  market: "BTC",
  rangePct: 10,
  levels: 10,
  spacing: "arithmetic",
  allocationPct: 50,
  lossLimitPct: 10,
  participationPct: 5,
  queueAheadPct: 100,
};

export const GRID_FIELDS = [
  { key: "rangePct", label: "Range ±%", min: 2, max: 40, step: 0.5 },
  { key: "levels", label: "Levels", min: 2, max: 20, step: 1, integer: true },
  { key: "allocationPct", label: "Allocation %", min: 5, max: 75, step: 1 },
  { key: "lossLimitPct", label: "Loss limit %", min: 0.5, max: 20, step: 0.5 },
  { key: "participationPct", label: "Participation %", min: 1, max: 20, step: 1 },
  { key: "queueAheadPct", label: "Queue ahead %", min: 0, max: 100, step: 5 },
] as const;

export const SIMULATION_HOURS = [24, 48, 96, 168] as const;

/** Per-field errors; empty means the params can be sent to the server. */
export function validateGridParams(params: GridParams): Partial<Record<keyof GridParams, string>> {
  const errors: Partial<Record<keyof GridParams, string>> = {};
  if (!isCoin(params.market) || params.market.includes(":")) errors.market = "Use a core market such as BTC.";
  for (const field of GRID_FIELDS) {
    const value = params[field.key];
    if (!Number.isFinite(value) || value < field.min || value > field.max) {
      errors[field.key] = `Between ${field.min} and ${field.max}.`;
    } else if ("integer" in field && !Number.isInteger(value)) {
      errors[field.key] = "Whole number.";
    }
  }
  if (params.spacing !== "arithmetic" && params.spacing !== "geometric") errors.spacing = "Pick a spacing.";
  return errors;
}

/** Read a stored config; anything out of range makes it unreadable, not "fixed". */
export function sanitizeGridParams(raw: unknown): GridParams | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const candidate: GridParams = {
    market: typeof record.market === "string" ? record.market : "",
    rangePct: Number(record.rangePct),
    levels: Number(record.levels),
    spacing: record.spacing === "geometric" ? "geometric" : "arithmetic",
    allocationPct: Number(record.allocationPct),
    lossLimitPct: Number(record.lossLimitPct),
    participationPct: Number(record.participationPct),
    queueAheadPct: Number(record.queueAheadPct),
  };
  return Object.keys(validateGridParams(candidate)).length === 0 ? candidate : null;
}

/** Signals only accept 5, 10 or 20 displayed levels. */
export function signalLevels(levels: number): 5 | 10 | 20 {
  return levels <= 7 ? 5 : levels <= 15 ? 10 : 20;
}

const fmt = (value: number | null, digits = 2) =>
  value === null ? "n/a" : value.toFixed(digits);

/**
 * Free text from the data layer (signal reasons, tiles, warnings) with
 * builder-dex prefixes removed: `xyz:TSLA` reads `TSLA`. Only a known dex id
 * (see `knownBuilderDexes`) followed by a ticker (uppercase letters and
 * digits, optional `k` scale prefix) is touched, so `ratio:2` and
 * `spread:High` survive.
 */
export function stripDexPrefixes(text: string): string {
  const dexes = knownBuilderDexes();
  if (!dexes.length) return text;
  return text.replace(
    new RegExp(`(?<![A-Za-z0-9])(?:${dexes.join("|")}):(k?[A-Z0-9]*[A-Z][A-Z0-9]*)(?![A-Za-z0-9])`, "g"),
    "$1",
  );
}

/**
 * How a market is named to the user and to the agent. Builder markets read
 * `TSLA (xyz perp)`: the clean asset plus the venue, so the agent can still
 * address the right market (`xyz:TSLA`) without the raw prefix being shown.
 */
export function marketLabel(coin: string): string {
  const parsed = parseHlCoin(coin);
  if (!parsed) return coin.replace(/^[a-z][a-z0-9]{0,15}:/, "");
  const name = parsed.scale === 1000 ? `${parsed.base} ×1000` : parsed.base;
  return parsed.dex ? `${name} (${parsed.dex} perp)` : name;
}

export type StrategyContext = {
  name: string;
  params: GridParams;
  signals?: SignalsResult | null;
  simulation?: Simulation | null;
};

/**
 * The text that opens a chat about a strategy. It carries only what the view
 * actually holds (params, plus signals/simulation if they were run and are
 * stamped with when), and asks the agent to refine, not to trade.
 */
export function strategyContextPrompt(context: StrategyContext): string {
  const { name, params, signals, simulation } = context;
  const lines = [
    `Help me refine my paper grid strategy "${name || "untitled"}" for ${marketLabel(params.market)}.`,
    "",
    "Parameters:",
    `- range ±${params.rangePct}%, ${params.levels} levels, ${params.spacing} spacing`,
    `- allocation ${params.allocationPct}%, loss limit ${params.lossLimitPct}%`,
    `- participation ${params.participationPct}%, queue ahead ${params.queueAheadPct}%`,
  ];
  if (signals) {
    lines.push("", `Latest observed signals (${new Date(signals.fetchedAt).toISOString()}): ${signals.status}`);
    if (signals.reason) lines.push(`- ${stripDexPrefixes(signals.reason)}`);
    for (const tile of signals.tiles) lines.push(`- ${stripDexPrefixes(tile.label)}: ${stripDexPrefixes(tile.value)}`);
    for (const warning of signals.warnings) lines.push(`- warning: ${stripDexPrefixes(warning)}`);
  }
  if (simulation) {
    lines.push(
      "",
      `Last simulation (${new Date(simulation.fetchedAt).toISOString()}, ${simulation.hours}h replay, MODELED depth and trade order):`,
    );
    for (const result of simulation.results) {
      lines.push(
        `- $${result.capital}: ${result.status}, net ${fmt(result.netReturnPct)}%, max drawdown ${fmt(result.maxDrawdownPct)}%, fees ${fmt(result.fees)}, funding ${fmt(result.funding)}`,
      );
    }
  }
  lines.push(
    "",
    "Suggest parameter changes and why. You can use the ante-markets tools (hl_market, grid_signals, grid_simulate) to test them. This is paper research only: no orders, wallets or keys.",
  );
  return lines.join("\n");
}

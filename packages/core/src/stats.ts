import { createRng } from "./synthetic.ts";
import type { FillEvent, FillKind } from "./replay.ts";

export type MonteCarloResult = {
  /** Fraction of shuffles whose running equity breached the floor. */
  readonly breachProbability: number | null;
  /** Shuffled-trade max drawdown percentiles, in percent of starting equity. */
  readonly maxDrawdownP50: number | null;
  readonly maxDrawdownP95: number | null;
  readonly samples: number;
};

/**
 * Shuffles the realized trade PnLs and replays the equity path. Teaching
 * stability gauge, not a prediction: reports how often the drawdown floor
 * breaks under order permutation and the 50/95th drawdown percentiles.
 */
export function monteCarlo(input: {
  readonly netPnls: readonly number[];
  readonly startingBalance: number;
  readonly floor: number | null;
  readonly seed: number;
  readonly samples?: number;
}): MonteCarloResult {
  const requested = input.samples ?? 1000;
  const samples = Number.isSafeInteger(requested) && requested > 0 ? requested : 0;
  if (samples === 0 || input.netPnls.length === 0 || input.startingBalance <= 0) {
    return { breachProbability: null, maxDrawdownP50: null, maxDrawdownP95: null, samples };
  }
  const rng = createRng(input.seed);
  const drawdowns: number[] = [];
  let breaches = 0;
  for (let sample = 0; sample < samples; sample += 1) {
    const shuffled = [...input.netPnls];
    for (let index = shuffled.length - 1; index > 0; index -= 1) {
      const other = Math.floor(rng.next() * (index + 1));
      const temp = shuffled[index] ?? 0;
      shuffled[index] = shuffled[other] ?? temp;
      shuffled[other] = temp;
    }
    let equity = input.startingBalance;
    let peak = input.startingBalance;
    let maxDrawdown = 0;
    let breached = false;
    for (const pnl of shuffled) {
      equity += pnl;
      peak = Math.max(peak, equity);
      maxDrawdown = Math.max(maxDrawdown, ((peak - equity) / peak) * 100);
      if (input.floor !== null && equity <= input.floor) {
        breached = true;
      }
    }
    drawdowns.push(maxDrawdown);
    if (breached) {
      breaches += 1;
    }
  }
  drawdowns.sort((a, b) => a - b);
  const percentile = (fraction: number): number =>
    drawdowns[Math.min(drawdowns.length - 1, Math.floor(fraction * drawdowns.length))] ?? 0;
  return {
    breachProbability: breaches / samples,
    maxDrawdownP50: percentile(0.5),
    maxDrawdownP95: percentile(0.95),
    samples,
  };
}

export type Trade = {
  readonly side: FillEvent["side"];
  readonly openBar: number;
  readonly closeBar: number;
  readonly entry: number;
  readonly exit: number;
  readonly qty: number;
  readonly exitKind: FillEvent["kind"];
  /** Price PnL minus both fees. Carry is reported on the session, not per trade. */
  readonly netPnl: number;
};

export type SessionStats = {
  readonly trades: number;
  readonly wins: number;
  readonly losses: number;
  readonly winRate: number | null;
  readonly netPnl: number;
  readonly grossProfit: number;
  readonly grossLoss: number;
  readonly profitFactor: number | null;
  readonly avgWin: number | null;
  readonly avgLoss: number | null;
  readonly expectancy: number | null;
  readonly bestTrade: number | null;
  readonly worstTrade: number | null;
  /** Largest peak-to-trough drop on the closing equity curve, in percent of the peak. */
  readonly maxDrawdownPct: number;
  readonly returnPct: number;
};

function isEntryFill(kind: FillKind): boolean {
  return kind === "open" || kind === "limit" || kind === "stop-entry";
}

type OpenTradeAcc = {
  side: FillEvent["side"];
  openBar: number;
  openQty: number;
  entryQty: number;
  entryValue: number;
  exitQty: number;
  exitValue: number;
  totalFee: number;
  totalPricePnl: number;
};

/**
 * Pairs entry fills (market open, limit, stop-entry — including same-side
 * adds) with their exit fills (partial or full closes, stops, targets,
 * breaches, liquidations) into completed round-trip trades.
 */
export function pairTrades(fills: readonly FillEvent[]): readonly Trade[] {
  const trades: Trade[] = [];
  let acc: OpenTradeAcc | null = null;
  for (const fill of fills) {
    if (isEntryFill(fill.kind)) {
      if (acc === null) {
        acc = {
          side: fill.side,
          openBar: fill.barIndex,
          openQty: fill.qty,
          entryQty: fill.qty,
          entryValue: fill.qty * fill.price,
          exitQty: 0,
          exitValue: 0,
          totalFee: fill.fee,
          totalPricePnl: 0,
        };
      } else {
        acc.openQty += fill.qty;
        acc.entryQty += fill.qty;
        acc.entryValue += fill.qty * fill.price;
        acc.totalFee += fill.fee;
      }
      continue;
    }
    if (acc === null) {
      continue;
    }
    acc.openQty -= fill.qty;
    acc.exitQty += fill.qty;
    acc.exitValue += fill.qty * fill.price;
    acc.totalFee += fill.fee;
    acc.totalPricePnl += fill.pricePnl;
    const closedAll = fill.kind !== "close" || acc.openQty <= Math.max(1e-9, acc.entryQty * 1e-9);
    if (closedAll) {
      trades.push({
        side: acc.side,
        openBar: acc.openBar,
        closeBar: fill.barIndex,
        entry: acc.entryQty > 0 ? acc.entryValue / acc.entryQty : fill.price,
        exit: acc.exitQty > 0 ? acc.exitValue / acc.exitQty : fill.price,
        qty: acc.entryQty,
        exitKind: fill.kind,
        netPnl: acc.totalPricePnl - acc.totalFee,
      });
      acc = null;
    }
  }
  return trades;
}

export type ReviewMetrics = SessionStats & {
  /** Per-bar Sharpe over the session's bar returns (not annualized). */
  readonly sharpe: number | null;
  readonly sortino: number | null;
  readonly calmar: number | null;
  readonly avgHoldBars: number | null;
};

export function reviewMetrics(input: {
  readonly fills: readonly FillEvent[];
  readonly equityCurve: readonly number[];
  readonly startingBalance: number;
}): ReviewMetrics {
  const stats = sessionStats(input);
  const returns: number[] = [];
  for (let index = 1; index < input.equityCurve.length; index += 1) {
    const previous = input.equityCurve[index - 1] ?? input.startingBalance;
    const current = input.equityCurve[index] ?? previous;
    if (previous > 0) {
      returns.push((current - previous) / previous);
    }
  }
  const count = returns.length;
  const mean = count === 0 ? 0 : returns.reduce((sum, value) => sum + value, 0) / count;
  const variance =
    count <= 1 ? 0 : returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (count - 1);
  const std = Math.sqrt(variance);
  const downside = Math.sqrt(
    returns.filter((value) => value < 0).reduce((sum, value) => sum + value * value, 0) /
      Math.max(1, count),
  );
  const trades = pairTrades(input.fills);
  const holds = trades.map((trade) => trade.closeBar - trade.openBar);
  return {
    ...stats,
    sharpe: std > 0 && count > 1 ? mean / std : null,
    sortino: downside > 0 && count > 1 ? mean / downside : null,
    calmar: stats.maxDrawdownPct > 0 ? stats.returnPct / stats.maxDrawdownPct : null,
    avgHoldBars:
      holds.length === 0 ? null : holds.reduce((sum, value) => sum + value, 0) / holds.length,
  };
}

export function sessionStats(input: {
  readonly fills: readonly FillEvent[];
  readonly equityCurve: readonly number[];
  readonly startingBalance: number;
}): SessionStats {
  const trades = pairTrades(input.fills);
  const pnls = trades.map((trade) => trade.netPnl);
  const winners = pnls.filter((pnl) => pnl > 0);
  // Breakeven trades count toward trades but neither wins nor losses.
  const losers = pnls.filter((pnl) => pnl < 0);
  const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
  const grossProfit = sum(winners);
  const grossLoss = -sum(losers);
  let peak = input.startingBalance;
  let maxDrawdownPct = 0;
  for (const equity of input.equityCurve) {
    peak = Math.max(peak, equity);
    if (peak > 0) {
      maxDrawdownPct = Math.max(maxDrawdownPct, ((peak - equity) / peak) * 100);
    }
  }
  const last = input.equityCurve[input.equityCurve.length - 1] ?? input.startingBalance;
  return {
    trades: trades.length,
    wins: winners.length,
    losses: losers.length,
    winRate: trades.length === 0 ? null : (winners.length / trades.length) * 100,
    netPnl: sum(pnls),
    grossProfit,
    grossLoss,
    profitFactor:
      grossLoss === 0
        ? grossProfit > 0
          ? Number.POSITIVE_INFINITY
          : null
        : grossProfit / grossLoss,
    avgWin: winners.length === 0 ? null : grossProfit / winners.length,
    avgLoss: losers.length === 0 ? null : -grossLoss / losers.length,
    expectancy: trades.length === 0 ? null : sum(pnls) / trades.length,
    bestTrade: pnls.length === 0 ? null : Math.max(...pnls),
    worstTrade: pnls.length === 0 ? null : Math.min(...pnls),
    maxDrawdownPct,
    returnPct:
      input.startingBalance <= 0
        ? 0
        : ((last - input.startingBalance) / input.startingBalance) * 100,
  };
}

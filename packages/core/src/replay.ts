import { PRACTICE_STARTING_BALANCE_USD, SAMPLE_BAR_MS, type MarketId } from "./constants.ts";
import {
  closePriceFromMark,
  fillPriceFromMark,
  gateSlippage,
  quoteClose,
  quoteOpen,
  type RejectReason,
  type SlipSettings,
} from "./fill.ts";
import { liqDistance, maintenanceMargin, sideSign, unrealizedPnl, type Side } from "./liq.ts";
import { includeUnrealized, leverageCap, resolvedTakerBps, type PracticePreset } from "./preset.ts";
import {
  logicalDayKey,
  priceForEquityFloor,
  profitTargetEquity,
  propEquity,
  resolvedMaxDrawdownUsd,
  staticFloorUsd,
  type PropBreach,
} from "./prop.ts";
import type { Bar } from "./series.ts";
import type { BuyingPowerPct } from "./types.ts";

/** Optional protective prices. `null` clears one; `undefined` leaves it. */
export type Bracket = {
  readonly stopLoss?: number | null;
  readonly takeProfit?: number | null;
};

export type SessionAction =
  | (SlipSettings &
      Bracket & {
        readonly kind: "open";
        readonly barIndex: number;
        readonly side: Side;
        readonly leverage: number;
        readonly powerPct: BuyingPowerPct;
      })
  | (SlipSettings &
      Bracket & {
        readonly kind: "limit";
        readonly barIndex: number;
        readonly side: Side;
        readonly leverage: number;
        readonly powerPct: BuyingPowerPct;
        readonly price: number;
      })
  | (SlipSettings &
      Bracket & {
        readonly kind: "stop";
        readonly barIndex: number;
        readonly side: Side;
        readonly leverage: number;
        readonly powerPct: BuyingPowerPct;
        readonly price: number;
      })
  | (SlipSettings & {
      readonly kind: "close";
      readonly barIndex: number;
      /** Fraction of the position to close; absent closes all of it. */
      readonly powerPct?: BuyingPowerPct;
    })
  | (Bracket & {
      readonly kind: "bracket";
      readonly barIndex: number;
    });

export type Position = {
  readonly market: MarketId;
  readonly side: Side;
  readonly qty: number;
  readonly entry: number;
  readonly leverage: number;
  readonly initialMargin: number;
  readonly isolatedMargin: number;
  readonly liqPrice: number;
  readonly stopLoss: number | null;
  readonly takeProfit: number | null;
  readonly openedAtMs: number;
  readonly openedAtBar: number;
};

export type FillKind =
  "open" | "close" | "stop" | "take-profit" | "breach" | "liquidation" | "limit" | "stop-entry";

export type FillEvent = {
  readonly barIndex: number;
  readonly timeMs: number;
  readonly market: MarketId;
  readonly side: Side;
  readonly kind: FillKind;
  readonly price: number;
  readonly qty: number;
  readonly fee: number;
  readonly pricePnl: number;
};

export type RejectEvent = {
  readonly barIndex: number;
  readonly reason: RejectReason;
};

export type Phase = "practice" | "target" | "drawdown" | "daily" | "liquidated";

/** A working limit/stop order the engine still holds at the cursor. */
export type PendingOrderInfo = {
  /** Index in the actions used to replay this frame, even for identical orders. */
  readonly actionIndex: number;
  readonly kind: "limit" | "stop";
  readonly side: Side;
  readonly price: number;
  readonly leverage: number;
  readonly powerPct: BuyingPowerPct;
  readonly placedAtBar: number;
};

export type Frame = {
  readonly barIndex: number;
  readonly timeMs: number;
  /** Closing mark (defaults to bar close). Intrabar triggers use high/low. */
  readonly mark: number;
  readonly cash: number;
  readonly equity: number;
  readonly available: number;
  readonly unrealizedPnl: number;
  readonly maintenance: number;
  readonly positionEquity: number | null;
  readonly position: Position | null;
  readonly liqPrice: number | null;
  readonly liqDistance: number | null;
  readonly failPrice: number | null;
  readonly dailyFailPrice: number | null;
  readonly maxDrawdownFloor: number | null;
  readonly dailyLossFloor: number | null;
  readonly profitTarget: number | null;
  readonly phase: Phase;
  readonly propBreach: PropBreach | null;
  readonly targetHit: boolean;
  readonly liquidated: boolean;
  readonly feesPaid: number;
  readonly carryPaid: number;
  /** Cumulative funding, signed: positive is paid, negative is received. */
  readonly fundingPaid: number;
  /** The window's funding total when the cursor sits on a settlement bar. */
  readonly fundingSettlement: number | null;
  readonly indexPrice: number | null;
  readonly fills: readonly FillEvent[];
  readonly rejects: readonly RejectEvent[];
  /** Working limit/stop orders, oldest first. */
  readonly pendingOrders: readonly PendingOrderInfo[];
  /** Equity at each bar close from bar 0 to the cursor. */
  readonly equityCurve: readonly number[];
};

export type MarginMode = "isolated" | "cross";

export type SessionInput = {
  readonly market: MarketId;
  readonly series: readonly Bar[];
  readonly preset: PracticePreset | null;
  readonly actions: readonly SessionAction[];
  readonly cursor: number;
  /** Cross margin counts the free cash toward the liquidation cushion. */
  readonly marginMode?: MarginMode;
  /** Per-window totals. Missing slots settle zero. An absent or empty array uses hourly funding. */
  readonly funding?: readonly (number | null | undefined)[] | undefined;
  /** Mark prices per bar; falls back to the bar close when absent. */
  readonly marks?: readonly number[];
  /** Index prices per bar; null in the frame when absent. */
  readonly index?: readonly number[];
};

type WorkingPosition = {
  market: MarketId;
  side: Side;
  qty: number;
  entry: number;
  leverage: number;
  initialMargin: number;
  isolatedMargin: number;
  liqPrice: number;
  stopLoss: number | null;
  takeProfit: number | null;
  impactBps: number;
  openedAtMs: number;
  openedAtBar: number;
};

/** A limit/stop order waiting for its price. Single-position desk: any market
    open cancels all of them; cancelling an order removes its action. */
type WorkingOrder = {
  actionIndex: number;
  kind: "limit" | "stop";
  side: Side;
  price: number;
  leverage: number;
  powerPct: BuyingPowerPct;
  slipToleranceBps: number;
  realizedImpactBps: number;
  stopLoss: number | null;
  takeProfit: number | null;
  placedAtBar: number;
};

function swapCost(preset: PracticePreset | null, notional: number, hours: number): number {
  if (preset === null || hours <= 0 || notional <= 0) {
    return 0;
  }
  if (preset.costModel !== "swap") {
    return 0;
  }
  const rate = preset.swapDailyRatePct;
  if (rate === null) {
    return 0;
  }
  return notional * (rate / 100) * (hours / 24);
}

/**
 * Funding settles at the window's last bar from the synthetic sequence.
 * Positive rate: longs pay shorts. Without a sequence the preset's flat
 * hourly stub keeps the original continuous behaviour.
 */
function fundingCost(
  preset: PracticePreset | null,
  notional: number,
  hours: number,
  side: Side,
  rate: number | null,
): number {
  if (preset === null || preset.costModel !== "funding" || !preset.venueFundingChangesBalance) {
    return 0;
  }
  if (rate !== null) {
    return sideSign(side) * notional * rate;
  }
  if (preset.fundingRatePerHour === null) {
    return 0;
  }
  return sideSign(side) * notional * preset.fundingRatePerHour * hours;
}

function phaseOf(input: {
  liquidated: boolean;
  propBreach: PropBreach | null;
  targetHit: boolean;
}): Phase {
  if (input.liquidated) {
    return "liquidated";
  }
  switch (input.propBreach) {
    case "daily":
      return "daily";
    case "max-dd":
      return "drawdown";
    case null:
      return input.targetHit ? "target" : "practice";
    default: {
      const unexpected: never = input.propBreach;
      throw new Error(`unexpected breach ${String(unexpected)}`);
    }
  }
}

/** Mark where the position equity equals maintenance. Cross margin counts
    the free cash toward the cushion; isolated counts only the position. */
function actualLiqPrice(position: WorkingPosition, marginMode: MarginMode, cash: number): number {
  const cushion =
    marginMode === "cross"
      ? cash + position.isolatedMargin - maintenanceMargin(position.initialMargin)
      : position.isolatedMargin - maintenanceMargin(position.initialMargin);
  return position.entry - (sideSign(position.side) * cushion) / position.qty;
}

/** True when each bracket price sits on its protective side of the reference. */
export function bracketValid(side: Side, reference: number, bracket: Bracket): boolean {
  const sign = sideSign(side);
  const { stopLoss, takeProfit } = bracket;
  if (stopLoss !== undefined && stopLoss !== null) {
    if (!Number.isFinite(stopLoss) || stopLoss <= 0 || sign * (reference - stopLoss) <= 0) {
      return false;
    }
  }
  if (takeProfit !== undefined && takeProfit !== null) {
    if (!Number.isFinite(takeProfit) || takeProfit <= 0 || sign * (takeProfit - reference) <= 0) {
      return false;
    }
  }
  return true;
}

type Trigger = { readonly price: number; readonly kind: "stop" | "liquidation" | PropBreach };

export function replaySession(input: SessionInput): Frame {
  if (input.series.length === 0) {
    throw new Error("series is empty");
  }
  const cursor = Math.min(Math.max(input.cursor, 0), input.series.length - 1);
  const marginMode: MarginMode = input.marginMode ?? "isolated";
  const hasSchedule = Array.isArray(input.funding) && input.funding.length > 0;
  const starting = input.preset?.startingBalanceUsd ?? PRACTICE_STARTING_BALANCE_USD;
  const takerBps = resolvedTakerBps(input.preset);
  const useUPnL = includeUnrealized(input.preset);
  const drawdownAmount =
    input.preset === null
      ? null
      : resolvedMaxDrawdownUsd(starting, input.preset.maxDrawdownUsd, input.preset.maxDrawdownPct);
  const trailing = input.preset?.drawdownMode === "trailing";
  const profitTarget =
    input.preset === null || input.preset.profitTargetPct === null
      ? null
      : profitTargetEquity(starting, input.preset.profitTargetPct);
  const realizedDailyBase = input.preset?.dailyBase === "realized";
  const dailyPct = input.preset?.dailyLossLimitPct ?? null;

  let cash = starting;
  let position: WorkingPosition | null = null;
  let feesPaid = 0;
  let carryPaid = 0;
  let fundingPaid = 0;
  let liquidated = false;
  let propBreach: PropBreach | null = null;
  let targetHit = false;
  let dayKey: string | null = null;
  let dayStart = starting;
  let peak = starting;
  let lastCloseEquity = starting;
  let pending: WorkingOrder[] = [];
  const fills: FillEvent[] = [];
  const rejects: RejectEvent[] = [];
  const equityCurve: number[] = [];

  // shortcut: the trailing floor follows the closing high-water mark and locks at the
  // starting balance, like most evals; upgrade if a preset needs intrabar trailing.
  const maxFloor = (): number | null =>
    drawdownAmount === null
      ? null
      : trailing
        ? Math.min(starting, peak - drawdownAmount)
        : staticFloorUsd(starting, drawdownAmount);
  const dailyFloor = (): number | null =>
    dailyPct === null ? null : dayStart * (1 - dailyPct / 100);

  const equityAt = (price: number): { equity: number; upnl: number } => {
    if (position === null) {
      return { equity: cash, upnl: 0 };
    }
    const upnl = unrealizedPnl(position.side, position.qty, position.entry, price);
    return { equity: cash + position.isolatedMargin + upnl, upnl };
  };

  const floorPrice = (floor: number | null): number | null =>
    position === null || floor === null || !useUPnL
      ? null
      : priceForEquityFloor({
          floor,
          cash,
          isolatedMargin: position.isolatedMargin,
          qty: position.qty,
          entry: position.entry,
          side: position.side,
        });

  const exit = (index: number, bar: Bar, kind: FillKind, price: number): void => {
    exitPart(index, bar, kind, price, 1);
  };

  /** Close a fraction of the position; the margin and PnL scale with it. */
  const exitPart = (
    index: number,
    bar: Bar,
    kind: FillKind,
    price: number,
    fraction: number,
  ): void => {
    if (position === null || fraction <= 0) {
      return;
    }
    const whole = fraction >= 1 - 1e-9;
    const qty = whole ? position.qty : position.qty * fraction;
    const rawPnl = unrealizedPnl(position.side, qty, position.entry, price);
    // Isolated caps loss at the position's margin share; cross can draw on free cash.
    const marginShare = whole ? position.isolatedMargin : position.isolatedMargin * fraction;
    const maxLoss = marginMode === "cross" ? marginShare + cash : marginShare;
    const capped = Math.max(0, maxLoss);
    const pricePnl = Math.max(rawPnl, -capped);
    const netBeforeFee = marginShare + pricePnl;
    const feeCap =
      marginMode === "cross" ? Math.max(0, cash + netBeforeFee) : Math.max(0, netBeforeFee);
    const fee = kind === "liquidation" ? 0 : Math.min(qty * price * (takerBps / 10_000), feeCap);
    if (marginMode === "cross") {
      cash = Math.max(0, cash + netBeforeFee - fee);
    } else {
      const back = Math.max(0, netBeforeFee - fee);
      cash += back;
    }
    feesPaid += fee;
    fills.push({
      barIndex: index,
      timeMs: bar.timeMs,
      market: position.market,
      side: position.side,
      kind,
      price,
      qty,
      fee,
      pricePnl,
    });
    if (whole) {
      position = null;
    } else {
      position.qty -= qty;
      position.initialMargin *= 1 - fraction;
      position.isolatedMargin -= marginShare;
      position.liqPrice = actualLiqPrice(position, marginMode, cash);
    }
  };

  const maintenanceTriggeredAt = (mark: number): boolean => {
    if (position === null) {
      return false;
    }
    const upnl = unrealizedPnl(position.side, position.qty, position.entry, mark);
    const buffer = marginMode === "cross" ? cash : 0;
    const equity = buffer + position.isolatedMargin + upnl;
    // Also honour an exact touch of the solved price despite PnL rounding.
    return equity <= maintenanceMargin(position.initialMargin) || mark === position.liqPrice;
  };

  const checkMaintenance = (index: number, bar: Bar, mark: number): void => {
    if (maintenanceTriggeredAt(mark)) {
      exit(index, bar, "liquidation", mark);
      liquidated = true;
    }
  };

  const runIntrabarExits = (
    index: number,
    bar: Bar,
    refPrice: number,
    midBarStop = false,
    closingMark = bar.close,
  ): void => {
    if (position === null || liquidated || propBreach !== null) {
      return;
    }
    const long = position.side === "long";
    const best = long ? bar.high : bar.low;
    // A stop triggered on the way to the favourable extreme missed the earlier adverse wick.
    // Unless the target was reached first, the path on to the close still follows the fill.
    const targetAhead =
      position.takeProfit !== null &&
      (long ? best >= position.takeProfit : best <= position.takeProfit);
    const worst = !midBarStop
      ? long
        ? bar.low
        : bar.high
      : targetAhead
        ? refPrice
        : long
          ? Math.min(refPrice, bar.close)
          : Math.max(refPrice, bar.close);
    const openedPastTarget =
      position.takeProfit !== null &&
      (long ? refPrice >= position.takeProfit : refPrice <= position.takeProfit);
    const liqPrice = position.liqPrice;
    // After a mid-bar stop entry, liquidation stays with the closing maintenance check;
    // only defer crossed stops/floors beyond liqPrice when that closing mark will actually liquidate.
    const closeLiquidates = midBarStop && maintenanceTriggeredAt(closingMark);
    const candidates: Trigger[] = midBarStop ? [] : [{ price: liqPrice, kind: "liquidation" }];
    if (position.stopLoss !== null) {
      candidates.push({ price: position.stopLoss, kind: "stop" });
    }
    const dailyPrice = floorPrice(dailyFloor());
    if (dailyPrice !== null) {
      candidates.push({ price: dailyPrice, kind: "daily" });
    }
    const maxPrice = floorPrice(maxFloor());
    if (maxPrice !== null) {
      candidates.push({ price: maxPrice, kind: "max-dd" });
    }
    // The first level touched on the way to the worst print wins.
    const hit = candidates
      .filter(
        (item) => Number.isFinite(item.price) && (long ? worst <= item.price : worst >= item.price),
      )
      .filter((item) => !closeLiquidates || (long ? item.price > liqPrice : item.price < liqPrice))
      .sort((a, b) => (long ? b.price - a.price : a.price - b.price))[0];
    if (openedPastTarget) {
      exit(index, bar, "take-profit", refPrice);
    } else if (hit !== undefined) {
      // A gap through the trigger fills at the reference price.
      const level = long ? Math.min(hit.price, refPrice) : Math.max(hit.price, refPrice);
      // If that gap also passes liquidation, the venue liquidates first (unless a mid-bar stop's closing mark is safe).
      const kind =
        (!midBarStop || closeLiquidates) &&
        (long ? level <= position.liqPrice : level >= position.liqPrice)
          ? "liquidation"
          : hit.kind;
      switch (kind) {
        case "stop":
          exit(index, bar, "stop", closePriceFromMark(level, position.side, position.impactBps));
          break;
        case "liquidation":
          exit(index, bar, "liquidation", level);
          liquidated = true;
          break;
        case "daily":
        case "max-dd":
          exit(index, bar, "breach", level);
          propBreach = kind;
          break;
        default: {
          const unexpected: never = kind;
          throw new Error(`unexpected trigger ${String(unexpected)}`);
        }
      }
    } else if (
      position.takeProfit !== null &&
      (long ? best >= position.takeProfit : best <= position.takeProfit)
    ) {
      const level = long
        ? Math.max(position.takeProfit, refPrice)
        : Math.min(position.takeProfit, refPrice);
      exit(index, bar, "take-profit", level);
    }
  };

  for (let index = 0; index <= cursor; index += 1) {
    const bar = input.series[index];
    if (bar === undefined) {
      break;
    }
    const previous = index === 0 ? undefined : input.series[index - 1];

    if (input.preset?.dailyReset !== undefined && input.preset.dailyReset !== null) {
      const key = logicalDayKey(bar.timeMs, input.preset.dailyReset);
      if (key !== dayKey) {
        if (dayKey !== null) {
          dayStart = lastCloseEquity;
        }
        dayKey = key;
      }
    }

    if (position !== null && previous !== undefined) {
      const hours = (bar.timeMs - previous.timeMs) / SAMPLE_BAR_MS;
      const notional = position.qty * previous.close;
      const swap = swapCost(input.preset, notional, hours);
      const funding =
        input.preset?.costModel === "funding"
          ? fundingCost(
              input.preset,
              notional,
              hours,
              position.side,
              hasSchedule ? (input.funding?.[index] ?? 0) : null,
            )
          : 0;
      const cost = swap + funding;
      if (cost > 0) {
        const fromCash = Math.max(0, Math.min(cash, cost));
        cash -= fromCash;
        const remaining = cost - fromCash;
        const availableMargin = Math.max(0, position.isolatedMargin);
        const fromMargin = Math.min(availableMargin, remaining);
        position.isolatedMargin = availableMargin - fromMargin;
        const unpaid = remaining - fromMargin;
        const paid = fromCash + fromMargin;
        carryPaid += paid;
        fundingPaid += funding > 0 ? paid : funding;
        if (unpaid > 0) {
          exit(index, bar, "liquidation", bar.open);
          liquidated = true;
        } else {
          position.liqPrice = actualLiqPrice(position, marginMode, cash);
          checkMaintenance(index, bar, bar.open);
        }
      } else if (cost < 0) {
        cash += -cost;
        carryPaid += cost;
        fundingPaid += funding;
        position.liqPrice = actualLiqPrice(position, marginMode, cash);
      } else {
        position.liqPrice = actualLiqPrice(position, marginMode, cash);
      }
    }

    // Intrabar: assume the adverse extreme prints before the favourable one.
    runIntrabarExits(index, bar, bar.open);

    // Working limit/stop orders trigger intrabar while the desk is flat.
    if (position === null && !liquidated && propBreach === null && pending.length > 0) {
      for (const order of pending) {
        const long = order.side === "long";
        let fill: { price: number; impactBps: number } | null = null;
        if (order.kind === "limit") {
          if (long ? bar.low <= order.price : bar.high >= order.price) {
            const price = long ? Math.min(order.price, bar.open) : Math.max(order.price, bar.open);
            fill = { price, impactBps: 0 };
          }
        } else if (long ? bar.high >= order.price : bar.low <= order.price) {
          // A gap through the trigger fills at the open, like the bracket stop.
          const level = long ? Math.max(order.price, bar.open) : Math.min(order.price, bar.open);
          fill = { price: level, impactBps: order.realizedImpactBps };
        }
        if (fill === null) {
          continue;
        }
        const quote = quoteOpen({
          side: order.side,
          marginMode,
          leverage: order.leverage,
          powerPct: order.powerPct,
          cash,
          mark: fill.price,
          takerBps,
          slipToleranceBps: order.slipToleranceBps,
          realizedImpactBps: fill.impactBps,
        });
        if (!quote.ok) {
          rejects.push({ barIndex: index, reason: quote.reason });
          pending = pending.filter((item) => item !== order);
          continue;
        }
        cash = quote.remainingCash;
        feesPaid += quote.fee;
        position = {
          market: input.market,
          side: order.side,
          qty: quote.qty,
          entry: quote.fillPrice,
          leverage: order.leverage,
          initialMargin: quote.initialMargin,
          isolatedMargin: quote.initialMargin,
          liqPrice: quote.liqPrice,
          stopLoss: order.stopLoss,
          takeProfit: order.takeProfit,
          impactBps: order.realizedImpactBps,
          openedAtMs: bar.timeMs,
          openedAtBar: index,
        };
        position.liqPrice = actualLiqPrice(position, marginMode, cash);
        fills.push({
          barIndex: index,
          timeMs: bar.timeMs,
          market: input.market,
          side: order.side,
          kind: order.kind === "limit" ? "limit" : "stop-entry",
          price: quote.fillPrice,
          qty: quote.qty,
          fee: quote.fee,
          pricePnl: 0,
        });
        pending = pending.filter((item) => item !== order);
        // The trigger is the market price. Entry impact only changes the position's cost.
        checkMaintenance(index, bar, fill.price);
        const midBarStop = order.kind === "stop" && fill.price !== bar.open;
        runIntrabarExits(index, bar, fill.price, midBarStop, input.marks?.[index] ?? bar.close);
        break;
      }
    }

    const price = bar.close;
    const mark = input.marks?.[index] ?? price;
    // A stop-entry may follow the adverse extreme, but always precedes
    // this mark. Settle it and any carried position before close orders.
    checkMaintenance(index, bar, mark);
    for (let actionIndex = 0; actionIndex < input.actions.length; actionIndex += 1) {
      const action = input.actions[actionIndex];
      if (action?.barIndex !== index) {
        continue;
      }
      const frozen = liquidated || propBreach !== null;
      switch (action.kind) {
        case "open": {
          if (frozen) {
            rejects.push({ barIndex: index, reason: "account-frozen" });
            continue;
          }
          const allowed = input.preset?.markets;
          if (allowed !== null && allowed !== undefined && !allowed.includes(input.market)) {
            rejects.push({ barIndex: index, reason: "market-not-allowed" });
            continue;
          }
          if (action.leverage > leverageCap(input.preset, input.market)) {
            rejects.push({ barIndex: index, reason: "invalid-leverage" });
            continue;
          }
          // A market entry against the held side reverses: flat first, then size
          // the new position from the cash that remains. Quoting before the close
          // uses pre-close cash, and a cross-margin loss can already spend it.
          const held = position;
          const reversing = held !== null && held.side !== action.side;
          const quoteFor = (balance: number) =>
            quoteOpen({
              side: action.side,
              marginMode,
              leverage: action.leverage,
              powerPct: action.powerPct,
              cash: balance,
              mark,
              takerBps,
              slipToleranceBps: action.slipToleranceBps,
              realizedImpactBps: action.realizedImpactBps,
            });
          if (held !== null && held.side !== action.side) {
            const close = quoteClose({
              side: held.side,
              qty: held.qty,
              entry: held.entry,
              mark,
              takerBps,
              slipToleranceBps: action.slipToleranceBps,
              realizedImpactBps: action.realizedImpactBps,
            });
            if (!close.ok) {
              rejects.push({ barIndex: index, reason: close.reason });
              continue;
            }
            const openingFill = fillPriceFromMark(mark, action.side, action.realizedImpactBps);
            if (!bracketValid(action.side, openingFill, action)) {
              rejects.push({ barIndex: index, reason: "invalid-bracket" });
              continue;
            }
            // Slip, leverage, and power must fail while the old position is still open.
            // A fully margined account has no free cash, so probe with at least $1.
            const probe = quoteFor(Math.max(cash, 1));
            if (!probe.ok) {
              rejects.push({ barIndex: index, reason: probe.reason });
              continue;
            }
            exit(index, bar, "close", close.fillPrice);
          }
          const quote = quoteFor(cash);
          if (!quote.ok) {
            rejects.push({ barIndex: index, reason: quote.reason });
            continue;
          }
          if (!reversing && !bracketValid(action.side, quote.fillPrice, action)) {
            rejects.push({ barIndex: index, reason: "invalid-bracket" });
            continue;
          }
          cash = quote.remainingCash;
          feesPaid += quote.fee;
          if (position !== null && position.side === action.side) {
            // Same side adds: average entry and stack the margin.
            const totalQty = position.qty + quote.qty;
            position.entry =
              (position.qty * position.entry + quote.qty * quote.fillPrice) / totalQty;
            position.qty = totalQty;
            position.initialMargin += quote.initialMargin;
            position.isolatedMargin += quote.initialMargin;
            position.leverage = action.leverage;
            position.impactBps = action.realizedImpactBps;
            if (action.stopLoss !== undefined && action.stopLoss !== null) {
              position.stopLoss = action.stopLoss;
            }
            if (action.takeProfit !== undefined && action.takeProfit !== null) {
              position.takeProfit = action.takeProfit;
            }
            position.liqPrice = actualLiqPrice(position, marginMode, cash);
          } else {
            position = {
              market: input.market,
              side: action.side,
              qty: quote.qty,
              entry: quote.fillPrice,
              leverage: action.leverage,
              initialMargin: quote.initialMargin,
              isolatedMargin: quote.initialMargin,
              liqPrice: quote.liqPrice,
              stopLoss: action.stopLoss ?? null,
              takeProfit: action.takeProfit ?? null,
              impactBps: action.realizedImpactBps,
              openedAtMs: bar.timeMs,
              openedAtBar: index,
            };
            position.liqPrice = actualLiqPrice(position, marginMode, cash);
          }
          fills.push({
            barIndex: index,
            timeMs: bar.timeMs,
            market: input.market,
            side: action.side,
            kind: "open",
            price: quote.fillPrice,
            qty: quote.qty,
            fee: quote.fee,
            pricePnl: 0,
          });
          // A market entry cancels working orders.
          pending = [];
          checkMaintenance(index, bar, mark);
          break;
        }
        case "limit":
        case "stop": {
          const kind = action.kind;
          if (frozen) {
            rejects.push({ barIndex: index, reason: "account-frozen" });
            continue;
          }
          if (position !== null) {
            rejects.push({ barIndex: index, reason: "position-open" });
            continue;
          }
          const allowed = input.preset?.markets;
          if (allowed !== null && allowed !== undefined && !allowed.includes(input.market)) {
            rejects.push({ barIndex: index, reason: "market-not-allowed" });
            continue;
          }
          if (action.leverage > leverageCap(input.preset, input.market)) {
            rejects.push({ barIndex: index, reason: "invalid-leverage" });
            continue;
          }
          if (!Number.isFinite(action.price) || action.price <= 0) {
            rejects.push({ barIndex: index, reason: "invalid-price" });
            continue;
          }
          if (!bracketValid(action.side, action.price, action)) {
            rejects.push({ barIndex: index, reason: "invalid-bracket" });
            continue;
          }
          const slip = gateSlippage(action);
          if (slip !== null) {
            rejects.push({ barIndex: index, reason: slip });
            continue;
          }
          pending.push({
            actionIndex,
            kind,
            side: action.side,
            price: action.price,
            leverage: action.leverage,
            powerPct: action.powerPct,
            slipToleranceBps: action.slipToleranceBps,
            realizedImpactBps: action.realizedImpactBps,
            stopLoss: action.stopLoss ?? null,
            takeProfit: action.takeProfit ?? null,
            placedAtBar: index,
          });
          break;
        }
        case "close": {
          if (position === null) {
            rejects.push({ barIndex: index, reason: "flat" });
            continue;
          }
          const fraction = (action.powerPct ?? 100) / 100;
          if (!Number.isFinite(fraction) || fraction <= 0 || fraction > 1) {
            rejects.push({ barIndex: index, reason: "invalid-power" });
            continue;
          }
          const quote = quoteClose({
            side: position.side,
            qty: position.qty,
            entry: position.entry,
            mark,
            takerBps,
            slipToleranceBps: action.slipToleranceBps,
            realizedImpactBps: action.realizedImpactBps,
          });
          if (!quote.ok) {
            rejects.push({ barIndex: index, reason: quote.reason });
            continue;
          }
          exitPart(index, bar, "close", quote.fillPrice, fraction);
          checkMaintenance(index, bar, mark);
          break;
        }
        case "bracket": {
          if (position === null) {
            rejects.push({ barIndex: index, reason: "flat" });
            continue;
          }
          if (!bracketValid(position.side, price, action)) {
            rejects.push({ barIndex: index, reason: "invalid-bracket" });
            continue;
          }
          if (action.stopLoss !== undefined) {
            position.stopLoss = action.stopLoss;
          }
          if (action.takeProfit !== undefined) {
            position.takeProfit = action.takeProfit;
          }
          break;
        }
        default: {
          const unexpected: never = action;
          throw new Error(`unexpected action ${String(unexpected)}`);
        }
      }
    }

    // Close check catches floors the intrabar solve skips (e.g. rules on realized equity).
    if (input.preset !== null && propBreach === null && !liquidated) {
      const closed = equityAt(mark);
      const assessed = propEquity(closed.equity, closed.upnl, useUPnL);
      const daily = dailyFloor();
      const floor = maxFloor();
      const breach: PropBreach | null =
        daily !== null && assessed <= daily
          ? "daily"
          : floor !== null && assessed <= floor
            ? "max-dd"
            : null;
      if (breach !== null) {
        exit(index, bar, "breach", mark);
        propBreach = breach;
      }
    }
    const settled = equityAt(mark);
    const settledAssessed = propEquity(settled.equity, settled.upnl, useUPnL);
    if (propBreach === null && !liquidated) {
      peak = Math.max(peak, settledAssessed);
      if (profitTarget !== null && !targetHit && settledAssessed >= profitTarget) {
        targetHit = true;
      }
    }
    // Realized base: balance plus reserved margin, without unrealized PnL.
    lastCloseEquity = realizedDailyBase
      ? cash + ((position as WorkingPosition | null)?.isolatedMargin ?? 0)
      : settledAssessed;
    equityCurve.push(settled.equity);
  }

  const lastBar = input.series[cursor];
  if (lastBar === undefined) {
    throw new Error("cursor is empty");
  }
  const mark = input.marks?.[cursor] ?? lastBar.close;
  const marked = equityAt(mark);
  const pos = position as WorkingPosition | null;
  const maxDrawdownFloor = maxFloor();
  const dailyLossFloor = dailyFloor();

  return {
    barIndex: cursor,
    timeMs: lastBar.timeMs,
    mark,
    cash,
    equity: marked.equity,
    available: cash,
    unrealizedPnl: marked.upnl,
    maintenance: pos === null ? 0 : maintenanceMargin(pos.initialMargin),
    positionEquity: pos === null ? null : pos.isolatedMargin + marked.upnl,
    position:
      pos === null
        ? null
        : {
            market: pos.market,
            side: pos.side,
            qty: pos.qty,
            entry: pos.entry,
            leverage: pos.leverage,
            initialMargin: pos.initialMargin,
            isolatedMargin: pos.isolatedMargin,
            liqPrice: pos.liqPrice,
            stopLoss: pos.stopLoss,
            takeProfit: pos.takeProfit,
            openedAtMs: pos.openedAtMs,
            openedAtBar: pos.openedAtBar,
          },
    liqPrice: pos?.liqPrice ?? null,
    liqDistance: pos === null ? null : liqDistance(mark, pos.liqPrice),
    failPrice: floorPrice(maxDrawdownFloor),
    dailyFailPrice: floorPrice(dailyLossFloor),
    maxDrawdownFloor,
    dailyLossFloor,
    profitTarget,
    phase: phaseOf({ liquidated, propBreach, targetHit }),
    propBreach,
    targetHit,
    liquidated,
    feesPaid,
    carryPaid,
    fundingPaid,
    fundingSettlement: input.funding?.[cursor] ?? null,
    indexPrice: input.index?.[cursor] ?? null,
    fills,
    rejects,
    pendingOrders:
      liquidated || propBreach !== null
        ? []
        : pending.map((order) => ({
            actionIndex: order.actionIndex,
            kind: order.kind,
            side: order.side,
            price: order.price,
            leverage: order.leverage,
            powerPct: order.powerPct,
            placedAtBar: order.placedAtBar,
          })),
    equityCurve,
  };
}

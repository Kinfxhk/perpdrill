import { describe, expect, it } from "vitest";
import {
  replaySession,
  syntheticFunding,
  syntheticMarks,
  syntheticSeries,
  type PracticePreset,
  type SessionAction,
} from "./index.ts";

function preset(overrides: Partial<PracticePreset> = {}): PracticePreset {
  return {
    format: "perps-prop-profile",
    version: 1,
    id: "funding-eval",
    displayName: "Funding Eval (test)",
    disclaimer: "",
    sourceUrls: [],
    profitTargetPct: 100,
    maxDrawdownPct: 100,
    maxDrawdownUsd: null,
    drawdownMode: "static",
    maxLeverage: null,
    dailyBase: "equity",
    group: "",
    choices: { profitTargetPct: null, dailyLossLimitPct: null },
    dailyLossLimitPct: null,
    dailyReset: null,
    equityIncludesUPnL: true,
    costModel: "funding",
    takerBps: 0,
    makerBps: null,
    swapDailyRatePct: null,
    fundingRatePerHour: 0.01,
    fundingIntervalHours: 1,
    venueFundingChangesBalance: true,
    startingBalanceUsd: 10_000,
    markets: null,
    note: "",
    ...overrides,
  };
}

function open(barIndex: number): SessionAction {
  return {
    kind: "open",
    barIndex,
    side: "long",
    leverage: 10,
    powerPct: 25,
    slipToleranceBps: 75,
    realizedImpactBps: 25,
  };
}

function short(barIndex: number): SessionAction {
  return { ...open(barIndex), side: "short" } as SessionAction;
}

describe("synthetic funding sequence", () => {
  it("settles only on the last bar of each window and repeats for a seed", () => {
    const a = syntheticFunding({
      seed: 7,
      bars: 130,
      timeframeMin: 1,
      meanPerHour: 0.01,
      intervalHours: 1,
    });
    const b = syntheticFunding({
      seed: 7,
      bars: 130,
      timeframeMin: 1,
      meanPerHour: 0.01,
      intervalHours: 1,
    });
    expect(a).toEqual(b);
    expect(a).toHaveLength(130);
    const settled = a.flatMap((rate, index) => (rate === null ? [] : [index]));
    expect(settled).toEqual([59, 119]);
    for (const rate of a) {
      if (rate !== null) {
        expect(Math.abs(rate)).toBeGreaterThan(0);
      }
    }
  });
});

describe("synthetic marks", () => {
  it("tracks the closes with a small persistent basis", () => {
    const closes = [100, 100.2, 100.1, 100.3, 100.2];
    const { index, mark } = syntheticMarks({ seed: 7, closes });
    expect(index).toHaveLength(5);
    expect(mark).toHaveLength(5);
    for (let i = 0; i < closes.length; i += 1) {
      expect(Math.abs((mark[i] ?? 0) - (closes[i] ?? 0)) / (closes[i] ?? 1)).toBeLessThan(0.005);
    }
    // Deterministic for the same seed.
    const again = syntheticMarks({ seed: 7, closes });
    expect(again.mark).toEqual(mark);
  });
});

describe("funding settlement in the engine", () => {
  it("charges a long the positive window total at the settlement bar", () => {
    const series = syntheticSeries({ market: "SYNTH-IDX1", seed: 1, bars: 100, timeframeMin: 60 });
    const frame = replaySession({
      market: "SYNTH-IDX1",
      series,
      preset: preset(),
      actions: [open(0)],
      cursor: 1,
      funding: [null, 0.03, ...Array.from({ length: 98 }, () => null)],
    });
    expect(frame.position).not.toBeNull();
    // Carry notional uses the previous bar close, like the engine.
    const expected = (frame.position?.qty ?? 0) * (series[0]?.close ?? 0) * 0.03;
    expect(frame.fundingPaid).toBeCloseTo(expected, 6);
    expect(frame.fundingSettlement).toBe(0.03);
    expect(expected).toBeGreaterThan(0);
  });

  it("pays a short when the window total is positive", () => {
    const series = syntheticSeries({ market: "SYNTH-IDX1", seed: 1, bars: 100, timeframeMin: 60 });
    const frame = replaySession({
      market: "SYNTH-IDX1",
      series,
      preset: preset(),
      actions: [short(0)],
      cursor: 1,
      funding: [null, 0.03, ...Array.from({ length: 98 }, () => null)],
    });
    const expected = -(frame.position?.qty ?? 0) * (series[0]?.close ?? 0) * 0.03;
    expect(frame.fundingPaid).toBeCloseTo(expected, 6);
    expect(frame.fundingPaid).toBeLessThan(0);
  });

  it("is zero outside settlement bars", () => {
    const frame = replaySession({
      market: "SYNTH-IDX1",
      series: syntheticSeries({ market: "SYNTH-IDX1", seed: 1, bars: 100, timeframeMin: 60 }),
      preset: preset(),
      actions: [open(0)],
      cursor: 0,
      funding: [null, 0.03],
    });
    expect(frame.fundingPaid).toBe(0);
    expect(frame.fundingSettlement).toBeNull();
  });
});

describe("mark price in the engine", () => {
  it("marks equity and PnL on the mark, not the last price", () => {
    const series = syntheticSeries({ market: "SYNTH-IDX1", seed: 1, bars: 100, timeframeMin: 60 });
    const marks = series.map((bar) => bar.close);
    marks[1] = (marks[1] ?? 0) + 500;
    const frame = replaySession({
      market: "SYNTH-IDX1",
      series,
      preset: preset({ costModel: "off" }),
      actions: [open(0)],
      cursor: 1,
      marks,
    });
    expect(frame.position).not.toBeNull();
    expect(frame.mark).toBe(marks[1]);
    expect(frame.unrealizedPnl).toBeGreaterThan(0);
    expect(frame.equity).toBeGreaterThan(10_000);
    expect(frame.equityCurve[1]).toBeGreaterThan(10_000);
  });

  it("falls back to the bar close without a mark series", () => {
    const frame = replaySession({
      market: "SYNTH-IDX1",
      series: syntheticSeries({ market: "SYNTH-IDX1", seed: 1, bars: 100, timeframeMin: 60 }),
      preset: preset({ costModel: "off" }),
      actions: [open(0)],
      cursor: 1,
    });
    expect(frame.mark).toBe(
      syntheticSeries({ market: "SYNTH-IDX1", seed: 1, bars: 100, timeframeMin: 60 })[1]?.close,
    );
  });
});

const flat = (index: number, price = 100) => ({
  timeMs: index * 3_600_000,
  open: price,
  high: price,
  low: price,
  close: price,
});
const entry = {
  kind: "open",
  barIndex: 0,
  side: "long",
  leverage: 10,
  powerPct: 25,
  slipToleranceBps: 75,
  realizedImpactBps: 0,
} as const;
const session = {
  market: "SYNTH-IDX1",
  series: [flat(0), flat(1), flat(2), flat(3)],
  preset: preset({ fundingIntervalHours: 4, maxDrawdownPct: 90, maxDrawdownUsd: 9000 }),
  actions: [entry],
  cursor: 1,
} as const;

function checked(input: Parameters<typeof replaySession>[0]) {
  const frame = replaySession(input);
  expect(frame.equity).toBeCloseTo(
    frame.cash + (frame.position?.isolatedMargin ?? 0) + frame.unrealizedPnl,
    8,
  );
  expect(frame.equityCurve.at(-1)).toBe(frame.equity);
  const netFills = frame.fills.reduce((sum, fill) => sum + fill.pricePnl - fill.fee, 0);
  expect(frame.equity).toBeCloseTo(
    (input.preset?.startingBalanceUsd ?? 2500) + netFills - frame.carryPaid + frame.unrealizedPnl,
    8,
  );
  return frame;
}

describe("hourly versus scheduled funding", () => {
  it.each([
    ["long", 0.06, 103, 101],
    ["short", -0.06, 97, 99],
  ] as const)(
    "counts unrealized gains toward maintenance after a %s pays funding",
    (side, rate, price, liq) => {
      const input = {
        ...session,
        series: [flat(0), flat(1, price), flat(2, liq)],
        actions: [{ ...entry, side, powerPct: 100 }],
        funding: [null, rate],
      } as const;
      const frame = checked(input);
      // $10,000 margin - $6,000 funding + 1,000 × $3 gain is above $5,000 maintenance.
      expect(frame.fundingPaid).toBe(6000);
      expect(frame.positionEquity).toBe(7000);
      expect(frame.maintenance).toBe(5000);
      expect(frame.liqPrice).toBe(liq);
      const touched = checked({ ...input, cursor: 2 });
      expect(touched.fills.at(-1)).toMatchObject({ kind: "liquidation", price: liq, barIndex: 2 });
      expect(touched.cash).toBe(5000);
    },
  );

  it.each(["long", "short"] as const)("settles a four-hour window once for a %s", (side) => {
    const actions = [{ ...entry, side }];
    const sign = side === "long" ? 1 : -1;
    for (const cursor of [0, 1, 2, 3]) {
      const input = { ...session, actions, cursor };
      const scheduled = checked({ ...input, funding: [null, null, null, 0.04] });
      expect(scheduled.fundingPaid).toBe(cursor === 3 ? sign * 1000 : 0);
      expect(scheduled.carryPaid).toBe(scheduled.fundingPaid);
      expect(scheduled.fundingSettlement).toBe(cursor === 3 ? 0.04 : null);
      const hourly = checked(input);
      expect(hourly.fundingPaid).toBeCloseTo(sign * cursor * 250);
      expect(hourly.carryPaid).toBe(hourly.fundingPaid);
    }
  });

  it("uses hourly funding for an empty schedule but treats a missing slot or zero as no charge", () => {
    expect(checked({ ...session, funding: undefined }).fundingPaid).toBe(250);
    expect(checked({ ...session, funding: [] }).fundingPaid).toBe(250);
    expect(checked({ ...session, funding: [null, undefined, 0.04] }).fundingPaid).toBe(0);
    const zero = checked({ ...session, funding: [null, 0] });
    expect(zero.fundingSettlement).toBe(0);
    expect(zero.fundingPaid).toBe(0);
    const truncated = checked({ ...session, funding: [null, 0.04], cursor: 3 });
    expect(truncated.fundingSettlement).toBeNull();
    expect(truncated.fundingPaid).toBe(1000);
  });

  it("accrues swap independently of a funding schedule", () => {
    const frame = checked({
      ...session,
      preset: preset({ costModel: "swap", swapDailyRatePct: 2.4 }),
      funding: [null, null, null, 0.04],
      cursor: 3,
    });
    expect(frame.fundingPaid).toBe(0);
    expect(frame.carryPaid).toBeCloseTo(75);
  });
});

describe("maintenance at the known closing mark", () => {
  it.each([
    ["open", 3],
    ["limit", 5],
  ] as const)("leaves zero cash after a full-power %s with fees", (kind, leverage) => {
    const full = { ...entry, kind, powerPct: 100, leverage, price: 100 } as const;
    const frame = checked({
      ...session,
      preset: preset({ costModel: "off", takerBps: 5 }),
      actions: [full, { ...entry, barIndex: 1 }],
    });
    // The fee and margin together spend the entire balance, even with rounding.
    expect(frame.cash).toBe(0);
    expect(frame.fills).toHaveLength(1);
    expect(frame.rejects).toEqual([{ barIndex: 1, reason: "insufficient-cash" }]);
  });

  it("settles a drawdown breach at the mark that triggered it", () => {
    const frame = checked({
      ...session,
      preset: preset({ costModel: "off", maxDrawdownPct: 5 }),
      marks: [100, 98],
    });
    expect(frame.phase).toBe("drawdown");
    expect(frame.fills.at(-1)).toMatchObject({ kind: "breach", price: 98, pricePnl: -500 });
    expect(frame.equity).toBe(9500);
  });

  it("liquidates a stop-entry at the close and freezes same-bar and later orders", () => {
    const input = {
      ...session,
      preset: null,
      series: [flat(0), { ...flat(1), high: 102, low: 90, close: 90 }, flat(2)],
      actions: [
        { ...entry, kind: "stop", price: 101 },
        { ...entry, barIndex: 1 },
        { ...entry, barIndex: 2 },
      ],
    } as const;
    for (const cursor of [1, 2]) {
      const frame = checked({ ...input, cursor });
      expect(frame.liquidated).toBe(true);
      expect(frame.position).toBeNull();
      expect(frame.fills.map((f) => [f.kind, f.price])).toEqual([
        ["stop-entry", 101],
        ["liquidation", 90],
      ]);
      expect(frame.cash).toBe(1875);
      expect(frame.rejects.map((r) => r.reason)).toEqual(Array(cursor).fill("account-frozen"));
    }
  });

  it.each([
    ["long", 94, 8500],
    ["long", 95, 8750],
    ["short", 106, 8500],
    ["short", 105, 8750],
  ] as const)("checks %s at mark %i before a same-close add or flip", (side, mark, cash) => {
    const input = {
      ...session,
      funding: [0, 0, 0, 0],
      marks: [100, mark, 100, 100],
      actions: [{ ...entry, side }],
    };
    const cross = checked({ ...input, marginMode: "cross" });
    expect(cross.liquidated).toBe(false);
    expect(cross.equity).toBe(cash);
    expect(cross.positionEquity).toBeLessThanOrEqual(cross.maintenance);
    const frame = checked({
      ...input,
      actions: [
        ...input.actions,
        { ...entry, barIndex: 1 },
        { ...entry, barIndex: 1, side: "short" },
      ],
    });
    expect(frame.liquidated).toBe(true);
    expect(frame.position).toBeNull();
    expect(frame.cash).toBe(cash);
    expect(frame.fills.map((f) => f.kind)).toEqual(["open", "liquidation"]);
    expect(frame.fills.at(-1)?.price).toBe(mark);
    expect(frame.rejects.map((r) => r.reason)).toEqual(["account-frozen", "account-frozen"]);
  });

  it("keeps an intrabar gap liquidation final even with a worse mark and a settlement", () => {
    const frame = checked({
      ...session,
      series: [flat(0), flat(1, 94)],
      marks: [100, 90],
      funding: [null, 0.04],
    });
    expect(frame.fills.map((f) => f.price)).toEqual([100, 94]);
    expect(frame.fundingPaid).toBe(1000);
    expect(frame.carryPaid).toBe(1000);
    expect(frame.cash).toBe(7500);
  });

  it("books entry fees and funding once when the closing mark liquidates a limit fill", () => {
    const frame = checked({
      ...session,
      preset: preset({ takerBps: 10, makerBps: 0 }),
      actions: [{ ...entry, kind: "limit", price: 100 }],
      marks: [100, 100, 94, 100],
      funding: [null, 0.04, 0.04, 0.04],
      cursor: 3,
    });
    // The first settlement precedes the limit fill and the last follows liquidation.
    const notional = 2500 / (0.1 + 0.001);
    expect(frame.fills.map((f) => f.kind)).toEqual(["limit", "liquidation"]);
    expect(frame.feesPaid).toBeCloseTo(notional * 0.001);
    expect(frame.fundingPaid).toBeCloseTo(notional * 0.04);
    expect(frame.carryPaid).toBe(frame.fundingPaid);
    expect(frame.cash).toBeCloseTo(10000 - notional * (0.001 + 0.04 + 0.06));
  });

  it("checks only the remaining quantity after a partial close", () => {
    const frame = checked({
      ...session,
      funding: [0],
      cursor: 2,
      marks: [100, 100, 95],
      actions: [entry, { ...entry, kind: "close", barIndex: 1, powerPct: 50 }],
    });
    expect(frame.fills.map((f) => [f.kind, f.qty])).toEqual([
      ["open", 250],
      ["close", 125],
      ["liquidation", 125],
    ]);
    expect(frame.cash).toBe(9375);
  });

  it("checks the new side after a flip before accepting another order", () => {
    const frame = checked({
      ...session,
      preset: null,
      actions: [
        entry,
        {
          ...entry,
          side: "short",
          barIndex: 1,
          leverage: 50,
          slipToleranceBps: 100,
          realizedImpactBps: 100,
        },
        { ...entry, barIndex: 1 },
      ],
    });
    expect(frame.fills.map((f) => f.kind)).toEqual(["open", "close", "open", "liquidation"]);
    expect(frame.rejects).toEqual([{ barIndex: 1, reason: "account-frozen" }]);
    expect(frame.position).toBeNull();
  });

  it("rechecks cross maintenance after an add consumes the free cash cushion", () => {
    const frame = checked({
      ...session,
      marginMode: "cross",
      marks: [100, 70],
      funding: [0],
      actions: [
        entry,
        { ...entry, barIndex: 1, powerPct: 100 },
        { ...entry, barIndex: 1, kind: "limit", price: 65 },
      ],
    });
    expect(frame.fills.map((f) => f.kind)).toEqual(["open", "open", "liquidation"]);
    expect(frame.cash).toBeCloseTo(2500);
    expect(frame.rejects).toEqual([{ barIndex: 1, reason: "account-frozen" }]);
  });
});

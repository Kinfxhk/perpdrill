import { describe, expect, it } from "vitest";
import { replaySession, type Bar, type SessionAction } from "./index.ts";

function bar(timeMs: number, open: number, high: number, low: number, close: number): Bar {
  return { timeMs, open, high, low, close };
}

// One calm bar, one wide bar, two trending bars.
const series: readonly Bar[] = [
  bar(0, 100, 105, 95, 100),
  bar(1, 101, 110, 99, 104),
  bar(2, 105, 115, 90, 108),
  bar(3, 109, 120, 100, 112),
];

function limit(
  barIndex: number,
  price: number,
  side: "long" | "short" = "long",
): Extract<SessionAction, { kind: "limit" }> {
  return {
    kind: "limit",
    barIndex,
    side,
    leverage: 10,
    powerPct: 25,
    price,
    slipToleranceBps: 75,
    realizedImpactBps: 25,
  };
}

function stop(
  barIndex: number,
  price: number,
  side: "long" | "short" = "long",
): Extract<SessionAction, { kind: "stop" }> {
  return {
    kind: "stop",
    barIndex,
    side,
    leverage: 10,
    powerPct: 25,
    price,
    slipToleranceBps: 75,
    realizedImpactBps: 25,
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

const run = (actions: readonly SessionAction[], cursor: number) =>
  replaySession({ market: "SYNTH-IDX1", series, preset: null, actions, cursor });

describe("limit and stop orders", () => {
  it("fills a buy limit intrabar at the limit price", () => {
    const frame = run([limit(0, 101)], 1);
    expect(frame.position).not.toBeNull();
    expect(frame.position?.entry).toBe(101);
    expect(frame.fills[0]?.kind).toBe("limit");
    expect(frame.fills[0]?.barIndex).toBe(1);
    expect(frame.pendingOrders).toHaveLength(0);
    expect(frame.fills[0]?.qty).toBeGreaterThan(0);
  });

  it("does not fill a limit on its placement bar", () => {
    // Bar 0 low is 95, so a 96 limit is already marketable at placement time,
    // but the order is placed at the bar close and cannot fill on bar 0.
    const atPlacement = run([limit(0, 96)], 0);
    expect(atPlacement.position).toBeNull();
    expect(atPlacement.pendingOrders).toHaveLength(1);
    // Bar 1 low is 99, bar 2 low is 90: the fill happens on bar 2.
    const later = run([limit(0, 96)], 2);
    expect(later.fills[0]?.kind).toBe("limit");
    expect(later.fills[0]?.barIndex).toBe(2);
    expect(later.fills[0]?.price).toBe(96);
  });

  it("keeps an untouched limit working", () => {
    const frame = run([limit(0, 50)], 3);
    expect(frame.position).toBeNull();
    expect(frame.pendingOrders).toHaveLength(1);
    expect(frame.pendingOrders[0]).toMatchObject({ kind: "limit", price: 50, placedAtBar: 0 });
  });

  it("triggers a buy stop on the high and fills with impact", () => {
    const frame = run([stop(0, 108)], 1);
    expect(frame.position).not.toBeNull();
    expect(frame.position?.entry).toBeCloseTo(108 * 1.0025, 6);
    expect(frame.fills[0]?.kind).toBe("stop-entry");
    expect(frame.fills[0]?.barIndex).toBe(1);
  });

  it("fills a gapped stop at the open", () => {
    // Bar 1 high is 110, bar 2 opens at 105 with high 115: a 112 stop gaps
    // through bar 2's open and fills there.
    const frame = run([stop(0, 112)], 2);
    expect(frame.fills[0]?.kind).toBe("stop-entry");
    expect(frame.position?.entry).toBeCloseTo(112 * 1.0025, 6);
  });

  it("keeps an untriggered stop working", () => {
    const frame = run([stop(0, 130)], 3);
    expect(frame.position).toBeNull();
    expect(frame.pendingOrders).toHaveLength(1);
    expect(frame.pendingOrders[0]?.kind).toBe("stop");
  });

  it.each([
    ["long", 102, 105, 99.75],
    ["short", 98, 95, 99.75],
  ] as const)(
    "liquidates a gapped %s stop-entry before a same-bar recovery",
    (side, trigger, price, liq) => {
      const frame = replaySession({
        market: "SYNTH-IDX1",
        series: [bar(0, 100, 100, 100, 100), bar(1, price, 106, 94, price)],
        preset: null,
        actions: [{ ...stop(0, trigger, side), realizedImpactBps: 0 }],
        cursor: 1,
      });
      // With 10x leverage, maintenance is reached 5% away from the opening fill.
      expect(frame.fills.map((fill) => [fill.kind, fill.price])).toEqual([
        ["stop-entry", price],
        ["liquidation", liq],
      ]);
      expect(frame.liquidated).toBe(true);
    },
  );

  it("takes profit beyond an intrabar stop-entry without replaying the earlier low", () => {
    const frame = run([{ ...stop(0, 108), stopLoss: 106, takeProfit: 109 }], 1);
    expect(frame.fills.at(-1)).toMatchObject({ kind: "take-profit", price: 109 });
    expect(frame.position).toBeNull();
  });

  it("checks maintenance on the stop trigger before a favourable move", () => {
    const frame = replaySession({
      market: "SYNTH-IDX1",
      series: [bar(0, 101, 101, 101, 101), bar(1, 101, 101, 98, 99)],
      preset: null,
      actions: [
        { ...stop(0, 100, "short"), leverage: 50, slipToleranceBps: 100, realizedImpactBps: 100 },
      ],
      cursor: 1,
    });
    // Selling at 99 puts the 50x short's liquidation price at 99.99, below the trigger.
    expect(frame.fills.at(-1)).toMatchObject({ kind: "liquidation", price: 100 });
  });

  it("rejects an invalid price", () => {
    const frame = run([limit(0, 0)], 3);
    expect(frame.pendingOrders).toHaveLength(0);
    expect(frame.rejects).toContainEqual({ barIndex: 0, reason: "invalid-price" });
  });

  it("rejects an order while a position is open", () => {
    const frame = run([open(0), limit(1, 100)], 2);
    expect(frame.pendingOrders).toHaveLength(0);
    expect(frame.rejects).toContainEqual({ barIndex: 1, reason: "position-open" });
  });

  it("cancels working orders when a market entry opens", () => {
    const frame = run([limit(0, 50), open(1)], 1);
    expect(frame.pendingOrders).toHaveLength(0);
    expect(frame.position).not.toBeNull();
  });

  it("cancels one working order without touching the other", () => {
    const both = run([limit(0, 50), stop(0, 130)], 3);
    expect(both.pendingOrders).toHaveLength(2);
    const one = run([stop(0, 130)], 3);
    expect(one.pendingOrders).toHaveLength(1);
    expect(one.pendingOrders[0]?.kind).toBe("stop");
  });

  it("fills a sell limit on the high at the limit price", () => {
    // Bar 1 high is 110, bar 2 high is 115: a 112 sell limit fills on bar 2.
    const frame = run([limit(0, 112, "short")], 2);
    expect(frame.position).not.toBeNull();
    expect(frame.position?.side).toBe("short");
    expect(frame.position?.entry).toBe(112);
    expect(frame.fills[0]?.kind).toBe("limit");
  });

  it("fills a marketable buy limit at the bar open rather than the worse limit price", () => {
    const custom: readonly Bar[] = [bar(0, 100, 102, 98, 100), bar(1, 100, 102, 99, 101)];
    const atOpen100 = replaySession({
      market: "SYNTH-IDX1",
      series: custom,
      preset: null,
      actions: [limit(0, 110)],
      cursor: 1,
    });
    expect(atOpen100.fills[0]?.kind).toBe("limit");
    expect(atOpen100.fills[0]?.price).toBe(100);
    expect(atOpen100.position?.entry).toBe(100);

    const gappedSeries: readonly Bar[] = [bar(0, 100, 102, 98, 100), bar(1, 90, 95, 89, 92)];
    const atOpen90 = replaySession({
      market: "SYNTH-IDX1",
      series: gappedSeries,
      preset: null,
      actions: [limit(0, 100)],
      cursor: 1,
    });
    expect(atOpen90.fills[0]?.kind).toBe("limit");
    expect(atOpen90.fills[0]?.price).toBe(90);
    expect(atOpen90.position?.entry).toBe(90);
  });

  it("rejects a pending stop at placement when realized impact exceeds tolerance", () => {
    const frame = run(
      [
        {
          kind: "stop",
          barIndex: 0,
          side: "long",
          leverage: 10,
          powerPct: 25,
          price: 108,
          slipToleranceBps: 50,
          realizedImpactBps: 75,
        },
      ],
      1,
    );
    expect(frame.pendingOrders).toHaveLength(0);
    expect(frame.rejects).toContainEqual({ barIndex: 0, reason: "impact-over-tolerance" });
  });

  it("removes a triggered pending order and records a reject when quoting fails", () => {
    // At 50x the short survives a mark just below 101. The 1% buyback
    // impact then consumes its remaining margin, leaving no cash for the limit.
    const frame = replaySession({
      market: "SYNTH-IDX1",
      series: [bar(0, 100, 100, 100, 100), bar(1, 100, 100, 100, 100), bar(2, 100, 100, 90, 95)],
      marks: [100, 100.995, 95],
      preset: null,
      actions: [
        {
          kind: "open",
          barIndex: 0,
          side: "short",
          leverage: 50,
          powerPct: 100,
          slipToleranceBps: 75,
          realizedImpactBps: 0,
        },
        {
          kind: "close",
          barIndex: 1,
          slipToleranceBps: 100,
          realizedImpactBps: 100,
        },
        limit(1, 95),
      ],
      cursor: 2,
    });
    expect(frame.cash).toBe(0);
    expect(frame.pendingOrders).toHaveLength(0);
    expect(frame.rejects).toContainEqual({ barIndex: 2, reason: "insufficient-cash" });
  });

  it("stops out a limit fill on the same bar when adverse extreme hits stop, but not a stop-entry", () => {
    const sameBarSeries: readonly Bar[] = [bar(0, 100, 102, 98, 100), bar(1, 105, 110, 90, 109)];
    const limitWithStop = replaySession({
      market: "SYNTH-IDX1",
      series: sameBarSeries,
      preset: null,
      actions: [{ ...limit(0, 100), stopLoss: 99, realizedImpactBps: 0 }],
      cursor: 1,
    });
    expect(limitWithStop.fills.map((f) => f.kind)).toEqual(["limit", "stop"]);
    expect(limitWithStop.fills[0]?.price).toBe(100);
    expect(limitWithStop.fills[1]?.price).toBe(99);
    expect(limitWithStop.position).toBeNull();

    // At 3x the low touches liquidation (90) and crosses SL (99), but could
    // precede the trigger at 108. The close (109) stays above the stop.
    const stopWithStop = replaySession({
      market: "SYNTH-IDX1",
      series: sameBarSeries,
      preset: null,
      actions: [{ ...stop(0, 108), leverage: 3, stopLoss: 99, realizedImpactBps: 0 }],
      cursor: 1,
    });
    expect(stopWithStop.fills.map((f) => f.kind)).toEqual(["stop-entry"]);
    expect(stopWithStop.position).not.toBeNull();
    expect(stopWithStop.position?.entry).toBe(108);
  });
});

describe("stop entry followed by a close beyond its bracket", () => {
  const replay = (next: Bar, action: SessionAction) =>
    replaySession({
      market: "SYNTH-IDX1",
      series: [bar(0, 100, 100, 100, 100), next],
      preset: null,
      actions: [action],
      cursor: 1,
    });

  it.each([
    ["long", bar(1, 100, 106, 94, 95), 102, 97, 110],
    ["short", bar(1, 100, 106, 94, 105), 98, 103, 90],
  ] as const)("stops out a %s on the fill bar", (side, next, price, sl, tp) => {
    const frame = replay(next, {
      ...stop(0, price, side),
      leverage: 2,
      stopLoss: sl,
      takeProfit: tp,
      realizedImpactBps: 0,
    });
    expect(frame.fills.map((fill) => [fill.kind, fill.price])).toEqual([
      ["stop-entry", price],
      ["stop", sl],
    ]);
    expect(frame.position).toBeNull();
  });

  it("still takes profit when the close holds above the stop", () => {
    const frame = replay(bar(1, 100, 106, 94, 104), {
      ...stop(0, 102),
      leverage: 2,
      stopLoss: 97,
      takeProfit: 105,
      realizedImpactBps: 0,
    });
    expect(frame.fills.map((fill) => fill.kind)).toEqual(["stop-entry", "take-profit"]);
  });

  it.each([
    ["long", bar(1, 99.5, 100.5, 98.5, 98.99), 100, 99, 99.01],
    ["short", bar(1, 100.5, 101.5, 99.5, 101.01), 100, 101, 100.99],
  ] as const)(
    "honours a %s stop at liqPrice when an independent closing mark avoids liquidation",
    (side, next, price, sl, mark) => {
      const frame = replaySession({
        market: "SYNTH-IDX1",
        series: [bar(0, 100, 100, 100, 100), next],
        marks: [100, mark],
        preset: null,
        actions: [
          {
            ...stop(0, price, side),
            leverage: 50,
            stopLoss: sl,
            realizedImpactBps: 0,
          },
        ],
        cursor: 1,
      });
      expect(frame.fills.map((fill) => [fill.kind, fill.price])).toEqual([
        ["stop-entry", price],
        ["stop", sl],
      ]);
      expect(frame.position).toBeNull();
      expect(frame.liquidated).toBe(false);
    },
  );

  it("still liquidates at the closing mark when both close and mark breach liquidation before SL", () => {
    const frame = replaySession({
      market: "SYNTH-IDX1",
      series: [bar(0, 100, 100, 100, 100), bar(1, 99.5, 100.5, 98.5, 98.5)],
      marks: [100, 98.5],
      preset: null,
      actions: [
        {
          ...stop(0, 100, "long"),
          leverage: 50,
          stopLoss: 98.6,
          realizedImpactBps: 0,
        },
      ],
      cursor: 1,
    });
    expect(frame.fills.map((fill) => fill.kind)).toEqual(["stop-entry", "liquidation"]);
    expect(frame.liquidated).toBe(true);
  });
});

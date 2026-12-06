import { describe, expect, it } from "vitest";
import type { SessionAction } from "@perpdrill/core";
import { commitBarAction } from "./session-actions.ts";

const openAction = (barIndex: number, side: "long" | "short" = "long"): SessionAction => ({
  kind: "open",
  barIndex,
  side,
  leverage: 10,
  powerPct: 25,
  slipToleranceBps: 75,
  realizedImpactBps: 25,
});

const closeAction = (barIndex: number, powerPct: 25 | 50 | 75 | 100 = 100): SessionAction => ({
  kind: "close",
  barIndex,
  powerPct,
  slipToleranceBps: 75,
  realizedImpactBps: 25,
});

const limitAction = (barIndex: number, price: number): SessionAction => ({
  kind: "limit",
  barIndex,
  side: "long",
  leverage: 10,
  powerPct: 25,
  price,
  slipToleranceBps: 75,
  realizedImpactBps: 25,
});

const stopAction = (barIndex: number, price: number): SessionAction => ({
  kind: "stop",
  barIndex,
  side: "long",
  leverage: 10,
  powerPct: 25,
  price,
  slipToleranceBps: 75,
  realizedImpactBps: 25,
});

const bracketAction = (barIndex: number, stopLoss: number): SessionAction => ({
  kind: "bracket",
  barIndex,
  stopLoss,
  takeProfit: null,
});

describe("commitBarAction", () => {
  it("preserves an earlier open when a same-bar close sits strictly after it", () => {
    const first = openAction(2, "long");
    const closed = closeAction(2, 100);
    const second = openAction(2, "short");
    const result = commitBarAction([first, closed], second, 2);
    expect(result).toHaveLength(3);
    expect(result).toEqual([first, closed, second]);
  });

  it("drops an earlier open on the same bar when no close sits after it", () => {
    const first = openAction(2, "long");
    const second = openAction(2, "short");
    const result = commitBarAction([first], second, 2);
    expect(result).toHaveLength(1);
    expect(result).toEqual([second]);
  });

  it("appends same-bar partial closes without dropping earlier closes", () => {
    const c1 = closeAction(2, 25);
    const c2 = closeAction(2, 50);
    const result = commitBarAction([c1], c2, 2);
    expect(result).toHaveLength(2);
    expect(result).toEqual([c1, c2]);
  });

  it("appends same-bar pending limit and stop orders without dropping earlier siblings", () => {
    const l1 = limitAction(2, 100);
    const l2 = limitAction(2, 90);
    const s1 = stopAction(2, 110);
    const afterLimits = commitBarAction([l1], l2, 2);
    expect(afterLimits).toHaveLength(2);
    expect(afterLimits).toEqual([l1, l2]);
    const afterStop = commitBarAction(afterLimits, s1, 2);
    expect(afterStop).toHaveLength(3);
  });

  it("replaces an earlier same-bar bracket so last wins", () => {
    const b1 = bracketAction(2, 95);
    const b2 = bracketAction(2, 98);
    const result = commitBarAction([b1], b2, 2);
    expect(result).toHaveLength(1);
    expect(result).toEqual([b2]);
  });
});

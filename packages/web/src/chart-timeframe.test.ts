import { describe, expect, it } from "vitest";
import type { Bar } from "@perpdrill/core";
import { paneTimeframeChoices, practiceSourceMin, resolvePaneBars } from "./chart-timeframe.ts";

function bar(timeMs: number, close = 100): Bar {
  return { timeMs, open: close, high: close + 1, low: close - 1, close };
}

describe("chart timeframe detection and fallback", () => {
  it("detects uniform bar spacing even when it differs from setup timeframe", () => {
    const base = 1_700_000_040_000; // aligned to 1m/5m/15m/60m? Let's use 1_700_006_400_000 (divisible by 60m)
    const series60m = [bar(base), bar(base + 3_600_000), bar(base + 7_200_000)];
    expect(practiceSourceMin(series60m, 15)).toBe(60);

    const series30m = [bar(base), bar(base + 1_800_000), bar(base + 3_600_000)];
    expect(practiceSourceMin(series30m, 15)).toBe(30);
  });

  it("returns null for irregular spacing and falls back to raw bars without blanking", () => {
    const irregular = [bar(1_700_000_000_000), bar(1_700_000_060_000), bar(1_700_000_240_000)];
    const sourceMin = practiceSourceMin(irregular, 15);
    expect(sourceMin).toBeNull();
    const resolved = resolvePaneBars({
      closed: irregular,
      painted: irregular,
      sourceMin,
      requestedMin: 15,
      hasPreview: false,
    });
    expect(resolved.selectedMin).toBeNull();
    expect(resolved.closedBars).toBe(irregular);
    expect(resolved.displayBars).toBe(irregular);
  });

  it("falls back to raw bars when uniform timestamps are not clock-aligned for resampling", () => {
    // Uniform 15m steps starting 1 minute past the hour (not aligned to 15m grid).
    const start = 1_700_006_400_000 + 60_000;
    const unaligned = [bar(start), bar(start + 900_000), bar(start + 1_800_000)];
    const sourceMin = practiceSourceMin(unaligned, 15);
    expect(sourceMin).toBe(15);
    const resolved = resolvePaneBars({
      closed: unaligned,
      painted: unaligned,
      sourceMin,
      requestedMin: 60,
      hasPreview: false,
    });
    expect(resolved.closedBars).toBe(unaligned);
    expect(resolved.displayBars).toBe(unaligned);
  });

  it("resamples upward when uniform bars match a coarser requested timeframe", () => {
    const start = 1_700_006_400_000; // divisible by 3_600_000
    const fifteen = Array.from({ length: 4 }, (_, idx) => bar(start + idx * 900_000, 100 + idx));
    const resolved = resolvePaneBars({
      closed: fifteen,
      painted: fifteen,
      sourceMin: 15,
      requestedMin: 60,
      hasPreview: false,
    });
    expect(resolved.selectedMin).toBe(60);
    expect(resolved.closedBars).toHaveLength(1);
    expect(resolved.displayBars).toHaveLength(1);
  });

  it("includes a non-standard detected timeframe in toolbar choices", () => {
    expect(paneTimeframeChoices(30)).toEqual([1, 3, 5, 15, 30, 60, 240]);
    expect(paneTimeframeChoices(15)).toEqual([1, 3, 5, 15, 60, 240]);
    expect(paneTimeframeChoices(null)).toEqual([1, 3, 5, 15, 60, 240]);
  });
});

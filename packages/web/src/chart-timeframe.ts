import {
  SYNTHETIC_TIMEFRAMES_MIN,
  resampleBars,
  seriesTimeframeMin,
  timeframeSupported,
  type Bar,
} from "@perpdrill/core";

/**
 * Detected bar spacing in minutes, or null when the series spacing is irregular.
 * Returns any positive uniform spacing even when it differs from `setupMin`.
 */
export function practiceSourceMin(series: readonly Bar[], setupMin: number): number | null {
  if (series.length < 2) {
    return setupMin > 0 ? setupMin : null;
  }
  const detected = seriesTimeframeMin(series);
  return detected !== null && detected > 0 ? detected : null;
}

export type ResolvedPaneBars = {
  readonly sourceMin: number | null;
  readonly selectedMin: number | null;
  readonly closedBars: readonly Bar[];
  readonly displayBars: readonly Bar[];
};

/**
 * Resolve chart bars for a pane, falling back to raw bars whenever timeframe detection
 * is null (e.g. gaps or irregular CSV) or resampling returns null.
 */
export function resolvePaneBars(input: {
  readonly closed: readonly Bar[];
  readonly painted: readonly Bar[];
  readonly sourceMin: number | null;
  readonly requestedMin: number;
  readonly hasPreview: boolean;
}): ResolvedPaneBars {
  const { closed, painted, sourceMin, requestedMin, hasPreview } = input;
  if (sourceMin === null) {
    return {
      sourceMin: null,
      selectedMin: null,
      closedBars: closed,
      displayBars: painted,
    };
  }
  const selectedMin = timeframeSupported(sourceMin, requestedMin) ? requestedMin : sourceMin;
  const closedResampled = resampleBars(closed, sourceMin, selectedMin);
  if (closedResampled === null) {
    return {
      sourceMin,
      selectedMin: sourceMin,
      closedBars: closed,
      displayBars: painted,
    };
  }
  const displayBars = hasPreview
    ? (resampleBars(painted, sourceMin, selectedMin) ?? closedResampled)
    : closedResampled;
  return {
    sourceMin,
    selectedMin,
    closedBars: closedResampled,
    displayBars,
  };
}

/** Timeframe chip choices for the pane toolbar, including a non-standard detected spacing. */
export function paneTimeframeChoices(sourceMin: number | null): readonly number[] {
  if (sourceMin !== null && !(SYNTHETIC_TIMEFRAMES_MIN as readonly number[]).includes(sourceMin)) {
    return [...SYNTHETIC_TIMEFRAMES_MIN, sourceMin].sort((a, b) => a - b);
  }
  return SYNTHETIC_TIMEFRAMES_MIN;
}

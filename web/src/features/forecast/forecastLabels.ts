/**
 * What the forecast responses support saying, shared by both forecast pages so
 * that the two cannot drift apart again.
 *
 * `/forecast` returns `history` from `load_time_series`
 * (app/services/forecasting/data_loader.py): one row per calendar day from the
 * first evaluation to the last, with the days between evaluations interpolated.
 * Only is_observed can distinguish measured and interpolated days.
 */

/**
 * The nominal level the server states for a band: `metadata.interval_level`.
 * `null` means the band mixes levels (the ensemble averages bounds); `undefined`
 * means an older response that does not carry the field.
 */
export type IntervalLevel = number | null | undefined;

export const SERIES_SCOPE = "Shared evaluations may include synthetic examples. These averages cannot establish whether an individual project will succeed.";

const COVERAGE_CAVEAT = "model-based, coverage not validated";

/**
 * What a band may be called. The level is named only when the server states
 * it; otherwise the band is a neutral model interval. The coverage caveat is
 * kept in every case: no response carries a coverage figure.
 */
export function bandLabel(level: IntervalLevel): string {
  if (level === 0.9) return `nominal 90% interval (${COVERAGE_CAVEAT})`;
  if (level === 0.95) return `nominal 95% interval (${COVERAGE_CAVEAT})`;
  return `model interval (${COVERAGE_CAVEAT})`;
}

/**
 * The reference line sits on the last history date, which is the last
 * observation. It is not the current clock.
 */
export function lastObservationLabel(ds: string): string {
  return `last observation ${ds}`;
}

/** Counts refer to daily means across the shared series, never to project outcomes. */
export function historySpan(history: ReadonlyArray<{ ds: string; is_observed?: boolean | null }>): string {
  const n = history.length;
  if (n === 0) return "no history";
  if (n === 1) return `1 calendar day, ${history[0].ds}`;
  const span = `${n} calendar days, ${history[0].ds} → ${history[n - 1].ds}`;
  if (history.some(p => p.is_observed == null)) return span + " · observed day count unavailable";
  const observed = history.filter(p => p.is_observed).length;
  return `${span} · ${observed} observed · ${n - observed} interpolated`;
}

const compactTick = new Intl.NumberFormat("en-US", {notation: "compact", maximumSignificantDigits: 3});

// Only abbreviate axis ticks. Keep the underlying units in the legend and tooltip.
export function axisLabel(value: number, metric: string) {
  if (metric === "prob") return (value * 100).toFixed(0) + "%";
  if (String(value).length <= 6) return String(value);
  const short = compactTick.format(value);
  return short.length <= 6 ? short : value.toExponential(1);
}

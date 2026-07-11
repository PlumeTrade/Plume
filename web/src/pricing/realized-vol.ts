/**
 * realized-vol.ts — annualized realized volatility from feed price history.
 *
 * ROUGH MODEL ESTIMATES FOR DISPLAY ONLY — never solvency inputs.
 * Feeds the quote engine's reference premiums and nothing else.
 *
 * Input shape: `{ ts: number; price: number }[]` — unix-second timestamp and
 * price in quote units. This matches the rows the feed-history fetcher
 * (script/feed-history.ts → validation/feed-history/*.json) persists from Chainlink round data
 * (ts = round updatedAt, price = answer scaled by feed decimals).
 * ESTIMATOR (documented per spec):
 * Quadratic-variation / zero-drift realized volatility on irregularly spaced
 * samples. With log-returns r_i = ln(p_i / p_{i-1}) over gaps dt_i seconds:
 *
 *     sigma_annual = sqrt( (Σ r_i²) / (Σ dt_i) × SECONDS_PER_YEAR )
 *
 * Why this form:
 * - Chainlink rounds are irregular (deviation + heartbeat triggers), so the
 *   classic "stddev of returns × sqrt(N per year)" is biased; normalizing
 *   summed squared returns by total elapsed time is the natural estimator of
 *   quadratic variation under irregular sampling.
 * - Zero-drift assumption: we do NOT subtract the mean return. Over the
 *   short windows used here (days–weeks) drift² × dt is second-order versus
 *   variance, and not de-meaning avoids the small-sample noise of estimating
 *   drift from a handful of points.
 * - Calendar annualization over 365 × 86,400 s: the token trades 24/7, so
 *   calendar time is the model clock. Session-time concentration of variance
 *   (the underlying equity only prints ~6.5 h/day) is corrected downstream
 *   by haircut.ts, not here.
 * Known bias: heartbeat-only rounds during closed market hours repeat the
 * last equity print, dragging measured vol DOWN versus true market-hours
 * vol. Acceptable for a display estimate; calibration refines it.
 *
 * Pure and deterministic: no clocks, no I/O. All times are explicit params.
 */

import { SECONDS_PER_YEAR } from "./black-scholes";

/** One feed history row: unix-second timestamp and price in quote units. */
export interface PriceRow {
  ts: number;
  price: number;
}

export interface RealizedVolOptions {
  /**
   * Lookback window in seconds. Only rows with ts in
   * (endTs − windowSeconds, endTs] are used. Default 14 days.
   */
  windowSeconds?: number;
  /**
   * Right edge of the window, unix seconds. Defaults to the newest row's ts
   * (keeps the function pure — pass the quote's nowTs explicitly when
   * pricing so stale history is truncated, not extrapolated).
   */
  endTs?: number;
}

/** Default lookback window: 14 days. */
export const DEFAULT_VOL_WINDOW_SECONDS = 14 * 86_400;

/** Minimum usable rows inside the window (2 rows = 1 return is too noisy). */
export const MIN_VOL_SAMPLES = 3;

/**
 * Annualized realized volatility from feed history rows.
 *
 * Rows are defensively sorted by ts; rows with non-finite or non-positive
 * prices and duplicate timestamps are dropped. Throws RangeError when fewer
 * than MIN_VOL_SAMPLES valid rows fall inside the window — the caller should
 * surface "insufficient history" rather than display a garbage number.
 */
export function realizedVol(rows: readonly PriceRow[], options: RealizedVolOptions = {}): number {
  const windowSeconds = options.windowSeconds ?? DEFAULT_VOL_WINDOW_SECONDS;
  if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) {
    throw new RangeError(`windowSeconds must be positive, got ${windowSeconds}`);
  }

  const clean = rows
    .filter((r) => Number.isFinite(r.ts) && Number.isFinite(r.price) && r.price > 0)
    .slice()
    .sort((a, b) => a.ts - b.ts);

  const endTs = options.endTs ?? clean[clean.length - 1]?.ts ?? 0;
  const startTs = endTs - windowSeconds;

  const windowed: PriceRow[] = [];
  for (const row of clean) {
    if (row.ts <= startTs || row.ts > endTs) continue;
    const prev = windowed[windowed.length - 1];
    if (prev !== undefined && row.ts === prev.ts) continue; // duplicate round
    windowed.push(row);
  }

  if (windowed.length < MIN_VOL_SAMPLES) {
    throw new RangeError(
      `realizedVol: need >= ${MIN_VOL_SAMPLES} rows inside the ${windowSeconds}s window, got ${windowed.length}`,
    );
  }

  let sumSquaredReturns = 0;
  let elapsedSeconds = 0;
  for (let i = 1; i < windowed.length; i++) {
    const prev = windowed[i - 1]!;
    const curr = windowed[i]!;
    const r = Math.log(curr.price / prev.price);
    sumSquaredReturns += r * r;
    elapsedSeconds += curr.ts - prev.ts;
  }
  if (elapsedSeconds <= 0) {
    throw new RangeError("realizedVol: window has no elapsed time between samples");
  }
  return Math.sqrt((sumSquaredReturns / elapsedSeconds) * SECONDS_PER_YEAR);
}

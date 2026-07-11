/**
 * earnings.ts — earnings-calendar volatility uplift for the quote engine.
 *
 * ROUGH MODEL ESTIMATES FOR DISPLAY ONLY — never solvency inputs.
 * This module only nudges the DISPLAYED reference premium.
 *
 * WHY THIS EXISTS: a fixed IV mislabels earnings-week options. Real
 * markets price a scheduled jump into any option whose life straddles an
 * earnings print, so listings that are correctly priced for earnings week
 * would show as ">2× model" scams on the board unless the model also knows
 * about earnings. This is the crudest correct-shaped fix: a flat multiplier
 * on vol when an earnings date falls inside the option's life.
 *
 * Pure and deterministic: no clocks; times are explicit unix-second params.
 */

/** Assets the app curates (deployments.json vetted markets). */
export type Asset = "NVDA" | "TSLA" | "SPY" | "AAPL";

/**
 * ============================================================================
 * !! OPERATOR-MAINTAINED DATA — SHIPS EMPTY ON PURPOSE !!
 *
 * Upcoming earnings timestamps (unix SECONDS, UTC) per asset. There is no
 * off-chain data source in this pure library, so THESE ARRAYS MUST BE
 * MAINTAINED BY HAND (or by a future fetcher) each quarter. Use the exact
 * announcement time when known (e.g. "after close" ≈ 21:00 UTC); a date-only
 * guess at 21:00 UTC is fine — the uplift only checks containment in the
 * option's life, not the hour of the jump.
 *
 * IF YOU LET THESE GO STALE THE MODEL SILENTLY MISPRICES EARNINGS WEEKS:
 * fairly-priced earnings listings get flagged as overpriced (">2× model"
 * scam flag) and the suggested premium for writers is far too cheap — a
 * fixed IV mislabels earnings-week options. Empty arrays mean "no uplift
 * ever", which is wrong every quarter for NVDA/TSLA/AAPL.
 *
 * SPY intentionally stays empty forever: an index ETF has no earnings event
 * (constituent earnings are diversified away; no single scheduled jump).
 * ============================================================================
 */
export const EARNINGS_DATES: Record<Asset, readonly number[]> = {
  NVDA: [],
  TSLA: [],
  SPY: [], // index ETF — no earnings; keep empty permanently
  AAPL: [],
};

/**
 * Default flat vol multiplier when the option's life contains >= 1 earnings
 * date. 1.4 is a deliberately crude, conservative-for-display midpoint of
 * the 1.3–2.0× short-dated IV expansion typically seen into single-stock
 * earnings. Refine from calibration data (model IV vs pool prices).
 */
export const DEFAULT_EARNINGS_UPLIFT_FACTOR = 1.4;

/**
 * Apply the earnings uplift to an annualized vol.
 *
 * CRUDE MULTIPLIER — documented semantics:
 * - If at least one earnings timestamp lies inside the option's life
 *   (nowTs, expiryTs] the vol is multiplied by `factor` ONCE. Multiple
 *   earnings inside one option life (only possible for multi-quarter
 *   tenors, which Plume does not list) still get a single uplift.
 * - Boundary: an earnings print exactly at expiry counts (the settlement
 *   round lands after the jump); one exactly at nowTs does not (the jump
 *   is already in the spot).
 * - No term-structure shaping: a real model would add jump variance to
 *   total variance (uplift shrinking as tenor grows). For Plume's
 *   week-scale tenors a flat multiplier is within display tolerance.
 *
 * @param vol           annualized volatility before uplift
 * @param nowTs         valuation time, unix seconds
 * @param expiryTs      option expiry, unix seconds
 * @param earningsDates earnings timestamps (unix seconds) for the asset
 * @param factor        multiplier when an earnings date is in the life
 * @returns uplifted (or unchanged) annualized vol
 */
export function earningsUplift(
  vol: number,
  nowTs: number,
  expiryTs: number,
  earningsDates: readonly number[],
  factor: number = DEFAULT_EARNINGS_UPLIFT_FACTOR,
): number {
  if (!Number.isFinite(vol) || vol < 0) {
    throw new RangeError(`vol must be a non-negative finite number, got ${vol}`);
  }
  if (!Number.isFinite(factor) || factor < 1) {
    throw new RangeError(`factor must be >= 1 (uplift never cuts vol), got ${factor}`);
  }
  const hasEarningsInLife = earningsDates.some((ts) => ts > nowTs && ts <= expiryTs);
  return hasEarningsInLife ? vol * factor : vol;
}

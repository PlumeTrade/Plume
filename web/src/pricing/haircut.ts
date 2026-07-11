/**
 * haircut.ts — weekend/overnight volatility haircut for 24/7-traded tokens.
 *
 * ROUGH MODEL ESTIMATES FOR DISPLAY ONLY — never solvency inputs.
 *
 * PROBLEM: Plume options live on tokenized stocks that trade 24/7, but the
 * underlying equity (and its Chainlink feed) only produces real price
 * discovery ~6.5 h/day, 5 days/week. Variance is therefore concentrated in
 * market hours. Pricing every calendar hour as equally risky OVERPRICES
 * options whose remaining life is mostly closed-market time (the classic
 * case: a Friday-afternoon → Monday weekly leg) and slightly underprices
 * lives that are mostly market hours.
 *
 * CRUDE FORMULA (start crude; refine from calibration data):
 * effective variance time = market-hours share, softened by an off-hours
 * weight. Let
 *
 *   f = market-open seconds in (nowTs, expiryTs) / total seconds  (this life)
 *   b = 32.5h / 168h ≈ 0.1935                (full-week market-hours share)
 *   w = OFF_HOURS_VARIANCE_WEIGHT            (off-hours variance per second,
 *                                             relative to open-hours = 1)
 *
 *   factor = sqrt( (f + w·(1−f)) / (b + w·(1−b)) )
 *   volEff = vol × factor
 *
 * Interpretation: each open-market second carries variance weight 1, each
 * closed second weight w. The denominator normalizes so that a life with
 * the same open/closed mix as a full generic week gets factor = 1 — the
 * input vol is presumed measured over full weeks of 24/7 feed history
 * (realized-vol.ts), so a generic week needs no correction. With w = 0 the
 * formula degenerates to the spec's pure "effective variance time = market
 * hours share" (a pure-weekend option would then price at zero, which is
 * wrong — tokens gap over news; hence the softening weight).
 *
 * KNOWN CRUDENESS (all deliberate, all display-tolerable, all calibratable):
 * - Market hours approximated as 13:30–20:00 UTC Mon–Fri (9:30–16:00 ET
 *   during daylight saving). No DST shift (1h error ~8 weeks/year), no
 *   exchange holidays, no half days.
 * - Off-hours weight w = 0.25 is a placeholder, not a measurement. The
 *   calibration job (model IV vs realized vs pool prices) is the intended
 *   source of a fitted value.
 * - Overnight/weekend jump risk is treated as uniform "slow time"; real
 *   overnight variance is lumpy (opens gap).
 *
 * Pure and deterministic: no clocks; times are explicit unix-second params.
 */

/** Market open, seconds after UTC midnight (13:30 UTC ≈ 9:30 ET in EDT). */
export const MARKET_OPEN_UTC_SECONDS = 13.5 * 3600;
/** Market close, seconds after UTC midnight (20:00 UTC ≈ 16:00 ET in EDT). */
export const MARKET_CLOSE_UTC_SECONDS = 20 * 3600;
/** Full-week market-hours share: 5 × 6.5h / 168h. */
export const BASELINE_MARKET_SHARE = (5 * 6.5) / (7 * 24);
/**
 * Variance weight of a closed-market second relative to an open-market
 * second (=1). Crude placeholder — refine from calibration data.
 */
export const OFF_HOURS_VARIANCE_WEIGHT = 0.25;

const DAY = 86_400;

/** Weekday of a unix timestamp in UTC: 0 = Sunday … 6 = Saturday. */
function utcWeekday(ts: number): number {
  // 1970-01-01 was a Thursday (= 4).
  return (((Math.floor(ts / DAY) + 4) % 7) + 7) % 7;
}

/**
 * Approximate NYSE-open seconds inside [startTs, endTs] (unix seconds),
 * using the crude 13:30–20:00 UTC Mon–Fri window (no DST, no holidays).
 */
export function marketSecondsBetween(startTs: number, endTs: number): number {
  if (!Number.isFinite(startTs) || !Number.isFinite(endTs)) {
    throw new RangeError("marketSecondsBetween: timestamps must be finite");
  }
  if (endTs <= startTs) return 0;
  let total = 0;
  const firstDay = Math.floor(startTs / DAY);
  const lastDay = Math.floor((endTs - 1) / DAY);
  for (let day = firstDay; day <= lastDay; day++) {
    const weekday = utcWeekday(day * DAY);
    if (weekday === 0 || weekday === 6) continue; // Sunday / Saturday
    const open = day * DAY + MARKET_OPEN_UTC_SECONDS;
    const close = day * DAY + MARKET_CLOSE_UTC_SECONDS;
    const overlap = Math.min(endTs, close) - Math.max(startTs, open);
    if (overlap > 0) total += overlap;
  }
  return total;
}

/**
 * The multiplicative haircut factor for an option life [nowTs, expiryTs].
 * factor = 1 for a life whose open/closed mix matches a generic full week;
 * < 1 for closed-market-heavy lives (weekends, overnights); modestly > 1
 * for open-hours-only lives. Exposed separately for testing/inspection.
 */
export function weekendHaircutFactor(nowTs: number, expiryTs: number): number {
  const totalSeconds = expiryTs - nowTs;
  if (!(totalSeconds > 0)) {
    throw new RangeError(`weekendHaircutFactor: expiryTs must be > nowTs (got ${totalSeconds}s)`);
  }
  const f = marketSecondsBetween(nowTs, expiryTs) / totalSeconds;
  const w = OFF_HOURS_VARIANCE_WEIGHT;
  const b = BASELINE_MARKET_SHARE;
  return Math.sqrt((f + w * (1 - f)) / (b + w * (1 - b)));
}

/**
 * Apply the weekend/overnight haircut to an annualized vol measured on
 * calendar-time 24/7 feed history. See module header for the formula and
 * its (documented) crudeness.
 */
export function weekendHaircut(vol: number, nowTs: number, expiryTs: number): number {
  if (!Number.isFinite(vol) || vol < 0) {
    throw new RangeError(`vol must be a non-negative finite number, got ${vol}`);
  }
  return vol * weekendHaircutFactor(nowTs, expiryTs);
}

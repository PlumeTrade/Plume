/**
 * black-scholes.ts — Black-Scholes pricing core for the Plume quote engine.
 *
 * ROUGH MODEL ESTIMATES FOR DISPLAY ONLY. Outputs from this module are UX
 * reference prices ("rough estimate" labels, deviation flags, suggested
 * strikes). They are NEVER solvency inputs: protocol solvency rests on full
 * collateralization enforced on-chain and must never
 * depend on this model being correct.
 *
 * Math ported from script/premium.js (Abramowitz & Stegun 26.2.17 normal-CDF
 * approximation, |error| < 7.5e-8), generalized to puts, with an
 * implied-volatility bisection solver added.
 *
 * Assumptions:
 * - European-style Black-Scholes. Plume options are AMERICAN cash-settled;
 *   for short-dated options on non-dividend-paying tokens the early-exercise
 *   premium is small, and early exercise forfeits time value, so the European
 *   price is a reasonable *display* anchor. It is a known understatement for
 *   deep-ITM American puts.
 * - Calendar-time annualization: 365 days x 86,400 s (the chain never
 *   closes). Session-time effects are handled separately in haircut.ts.
 * - Flat continuously-compounded risk-free rate supplied by the caller.
 * - No dividends (tokenized stock feeds already reflect corporate actions
 *   via the uiMultiplier; discrete dividend jumps are ignored — crude).
 * - Pure and deterministic: NO Date.now / clocks. All times are explicit
 *   unix-second parameters.
 */

export type OptionKind = "call" | "put";

/** Seconds in a 365-day calendar year (24/7 annualization basis). */
export const SECONDS_PER_YEAR = 365 * 86_400;

/**
 * Standard normal CDF, Abramowitz & Stegun 26.2.17 polynomial approximation.
 * Same coefficients as script/premium.js; |error| < 7.5e-8.
 */
export function normCdf(x: number): number {
  const a1 = 0.31938153;
  const a2 = -0.356563782;
  const a3 = 1.781477937;
  const a4 = -1.821255978;
  const a5 = 1.330274429;
  const L = Math.abs(x);
  const k = 1 / (1 + 0.2316419 * L);
  const w =
    1 -
    (1 / Math.sqrt(2 * Math.PI)) *
      Math.exp((-L * L) / 2) *
      (a1 * k + a2 * k ** 2 + a3 * k ** 3 + a4 * k ** 4 + a5 * k ** 5);
  return x < 0 ? 1 - w : w;
}

/** Time to expiry in years (calendar 365d basis). Negative if already expired. */
export function yearFraction(nowTs: number, expiryTs: number): number {
  return (expiryTs - nowTs) / SECONDS_PER_YEAR;
}

function assertPositiveFinite(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number, got ${value}`);
  }
}

function d1(spot: number, strike: number, T: number, vol: number, rate: number): number {
  return (Math.log(spot / strike) + (rate + (vol * vol) / 2) * T) / (vol * Math.sqrt(T));
}

/**
 * Black-Scholes price for a call or put.
 *
 * @param kind     "call" | "put"
 * @param spot     current underlying price (> 0)
 * @param strike   strike price (> 0)
 * @param vol      annualized volatility (e.g. 0.45), calendar-365d basis
 * @param nowTs    valuation time, unix seconds
 * @param expiryTs expiry time, unix seconds
 * @param rate     continuously-compounded risk-free rate (default 0.05,
 *                 matching script/premium.js)
 * @returns option price in the same units as spot/strike (per 1 underlying)
 *
 * Edge behavior: T <= 0 returns intrinsic value; vol <= 0 returns the
 * deterministic-forward limit max(0, ±(S − K·e^(−rT))).
 */
export function bsPrice(
  kind: OptionKind,
  spot: number,
  strike: number,
  vol: number,
  nowTs: number,
  expiryTs: number,
  rate = 0.05,
): number {
  assertPositiveFinite(spot, "spot");
  assertPositiveFinite(strike, "strike");
  const T = yearFraction(nowTs, expiryTs);
  if (T <= 0) {
    return kind === "call" ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
  }
  const discountedK = strike * Math.exp(-rate * T);
  if (vol <= 0) {
    // sigma -> 0 limit: forward is deterministic.
    return kind === "call" ? Math.max(0, spot - discountedK) : Math.max(0, discountedK - spot);
  }
  const D1 = d1(spot, strike, T, vol, rate);
  const D2 = D1 - vol * Math.sqrt(T);
  if (kind === "call") {
    return spot * normCdf(D1) - discountedK * normCdf(D2);
  }
  return discountedK * normCdf(-D2) - spot * normCdf(-D1);
}

/**
 * Black-Scholes delta. Call delta in (0, 1); put delta in (−1, 0).
 * Edge behavior mirrors bsPrice: at T <= 0 or vol <= 0 delta collapses to
 * the ITM/OTM step function (0.5 exactly at the boundary).
 */
export function bsDelta(
  kind: OptionKind,
  spot: number,
  strike: number,
  vol: number,
  nowTs: number,
  expiryTs: number,
  rate = 0.05,
): number {
  assertPositiveFinite(spot, "spot");
  assertPositiveFinite(strike, "strike");
  const T = yearFraction(nowTs, expiryTs);
  if (T <= 0 || vol <= 0) {
    const forwardMoneyness = T > 0 ? spot - strike * Math.exp(-rate * T) : spot - strike;
    const step = forwardMoneyness > 0 ? 1 : forwardMoneyness < 0 ? 0 : 0.5;
    return kind === "call" ? step : step - 1;
  }
  const D1 = d1(spot, strike, T, vol, rate);
  return kind === "call" ? normCdf(D1) : normCdf(D1) - 1;
}

/** Implied-vol solver search bounds (annualized). */
export const IV_MIN = 1e-4;
export const IV_MAX = 10;

/**
 * Implied volatility via bisection.
 *
 * BS price is strictly increasing in vol (for T > 0), so bisection over
 * [IV_MIN, IV_MAX] converges unconditionally when the target premium is
 * attainable. The loop runs to a fixed interval width (~1e-13 vol after 120
 * halvings) rather than exiting early on price distance — for low-vega
 * options (deep ITM/OTM) a tiny price tolerance still allows a visibly wrong
 * vol, and 120 cheap iterations are not worth optimizing away. Throws
 * RangeError when the premium is outside the attainable band
 * [price(IV_MIN), price(IV_MAX)] — e.g. below intrinsic value — or when the
 * option is already expired (no vol information in an expired price).
 *
 * @param tolerance absolute price tolerance (premium units) used ONLY for
 *                  the attainable-band check at the bounds (default 1e-9)
 */
export function impliedVol(
  kind: OptionKind,
  premium: number,
  spot: number,
  strike: number,
  nowTs: number,
  expiryTs: number,
  rate = 0.05,
  tolerance = 1e-9,
): number {
  assertPositiveFinite(spot, "spot");
  assertPositiveFinite(strike, "strike");
  if (!Number.isFinite(premium) || premium < 0) {
    throw new RangeError(`premium must be a non-negative finite number, got ${premium}`);
  }
  if (yearFraction(nowTs, expiryTs) <= 0) {
    throw new RangeError("impliedVol: option is expired (expiryTs <= nowTs)");
  }
  const lowPrice = bsPrice(kind, spot, strike, IV_MIN, nowTs, expiryTs, rate);
  const highPrice = bsPrice(kind, spot, strike, IV_MAX, nowTs, expiryTs, rate);
  if (premium < lowPrice - tolerance || premium > highPrice + tolerance) {
    throw new RangeError(
      `impliedVol: premium ${premium} outside attainable band [${lowPrice}, ${highPrice}]`,
    );
  }
  let lo = IV_MIN;
  let hi = IV_MAX;
  for (let i = 0; i < 120; i++) {
    const mid = (lo + hi) / 2;
    const price = bsPrice(kind, spot, strike, mid, nowTs, expiryTs, rate);
    if (price < premium) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

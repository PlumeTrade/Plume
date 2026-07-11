/**
 * index.ts — Plume quote engine public API.
 *
 * ============================================================================
 * ROUGH MODEL ESTIMATES FOR DISPLAY ONLY.
 * Everything this library outputs is UX reference data: "rough estimate"
 * board labels, >2× deviation flags, suggested strikes, projected APY.
 * Solvency NEVER depends on model correctness — by design: the protocol
 * is fully collateralized on-chain regardless of what this engine says.
 * Never feed these numbers into collateral, settlement, or payout logic.
 * ============================================================================
 *
 * Pure, deterministic, versioned:
 * - No Date.now / clocks / I/O anywhere — all times are explicit unix-second
 *   parameters, so the same inputs always produce the same quote.
 * - Every quote carries ENGINE_VERSION so displayed quotes are attributable
 *   to the exact model revision ("every displayed quote records
 *   engine version"). Bump the version on ANY change to model behavior.
 *
 * Pricing pipeline (modelPremium / suggestedStrike):
 *   base vol   = caller-supplied realizedVol, or realized-vol.ts estimate
 *                from feed history rows
 *   + earnings = earnings.ts uplift when an earnings date falls inside the
 *                option's life (operator-maintained calendar!)
 *   − haircut  = haircut.ts weekend/overnight correction for 24/7 tokens
 *   → price    = black-scholes.ts (European BS as an American display anchor)
 */

import { bsDelta, bsPrice, type OptionKind } from "./black-scholes";
import { EARNINGS_DATES, earningsUplift, type Asset } from "./earnings";
import { weekendHaircut } from "./haircut";
import { realizedVol as estimateRealizedVol, type PriceRow } from "./realized-vol";

export {
  bsPrice,
  bsDelta,
  impliedVol,
  normCdf,
  yearFraction,
  SECONDS_PER_YEAR,
  IV_MIN,
  IV_MAX,
  type OptionKind,
} from "./black-scholes";
export {
  realizedVol,
  DEFAULT_VOL_WINDOW_SECONDS,
  MIN_VOL_SAMPLES,
  type PriceRow,
  type RealizedVolOptions,
} from "./realized-vol";
export {
  EARNINGS_DATES,
  earningsUplift,
  DEFAULT_EARNINGS_UPLIFT_FACTOR,
  type Asset,
} from "./earnings";
export {
  weekendHaircut,
  weekendHaircutFactor,
  marketSecondsBetween,
  BASELINE_MARKET_SHARE,
  OFF_HOURS_VARIANCE_WEIGHT,
  MARKET_OPEN_UTC_SECONDS,
  MARKET_CLOSE_UTC_SECONDS,
} from "./haircut";

/**
 * Quote-engine version stamped on every result. Bump on ANY model-behavior
 * change (formula, constant, default) so displayed quotes stay attributable.
 */
export const ENGINE_VERSION = "qe-0.1.0";

/**
 * Risk-free rate default, continuously compounded. Matches the
 * script/premium.js reference default. Display-grade approximation of
 * short-tenor USD rates; override per quote if desired.
 */
export const DEFAULT_RISK_FREE_RATE = 0.05;

/** Default target |delta| for the suggested strike (~15-delta weekly). */
export const DEFAULT_TARGET_DELTA = 0.15;

export interface ModelPremiumInput {
  /** Current underlying price in quote units (> 0). */
  spot: number;
  /** Strike in quote units (> 0). */
  strike: number;
  /** Option expiry, unix seconds. */
  expiryTs: number;
  /** Valuation time, unix seconds (must be < expiryTs). */
  nowTs: number;
  /**
   * Asset symbol. Known assets ("NVDA" | "TSLA" | "SPY" | "AAPL") get their
   * operator-maintained earnings calendar applied; unknown symbols price
   * with no earnings uplift.
   */
  asset: Asset | (string & {});
  kind: OptionKind;
  /**
   * Annualized realized vol (calendar-365d, 24/7 basis). Takes precedence
   * over historyRows when both are provided.
   */
  realizedVol?: number;
  /**
   * Feed history rows ({ts, price}, unix seconds) used to estimate realized
   * vol when `realizedVol` is not supplied. Rows after nowTs are ignored
   * (no lookahead).
   */
  historyRows?: readonly PriceRow[];
  /** Override the earnings calendar (mainly for tests). Default: EARNINGS_DATES[asset]. */
  earningsDates?: readonly number[];
  /** Continuously-compounded risk-free rate. Default DEFAULT_RISK_FREE_RATE. */
  rate?: number;
}

export interface ModelPremiumResult {
  /** Model premium per 1 option (1 underlying token), in quote units. ROUGH ESTIMATE. */
  premium: number;
  /**
   * The effective annualized vol the premium was computed with (base
   * realized vol, after earnings uplift and weekend haircut) — i.e. the
   * model's implied vol for this quote.
   */
  iv: number;
  /** Black-Scholes delta: call in (0,1), put in (−1,0). */
  delta: number;
  /** Engine version that produced this quote (record alongside any display). */
  engineVersion: string;
}

function resolveBaseVol(input: {
  realizedVol?: number;
  historyRows?: readonly PriceRow[];
  nowTs: number;
}): number {
  if (input.realizedVol !== undefined) {
    if (!Number.isFinite(input.realizedVol) || input.realizedVol <= 0) {
      throw new RangeError(`realizedVol must be positive and finite, got ${input.realizedVol}`);
    }
    return input.realizedVol;
  }
  if (input.historyRows !== undefined) {
    return estimateRealizedVol(input.historyRows, { endTs: input.nowTs });
  }
  throw new RangeError(
    "modelPremium/suggestedStrike: provide either realizedVol or historyRows — the engine refuses to invent a volatility",
  );
}

function effectiveVol(input: {
  realizedVol?: number;
  historyRows?: readonly PriceRow[];
  earningsDates?: readonly number[];
  asset: string;
  nowTs: number;
  expiryTs: number;
}): number {
  if (!(input.expiryTs > input.nowTs)) {
    throw new RangeError(
      `expiryTs (${input.expiryTs}) must be after nowTs (${input.nowTs}) — expired options have no model premium`,
    );
  }
  const base = resolveBaseVol(input);
  const dates =
    input.earningsDates ?? (EARNINGS_DATES as Record<string, readonly number[]>)[input.asset] ?? [];
  const uplifted = earningsUplift(base, input.nowTs, input.expiryTs, dates);
  return weekendHaircut(uplifted, input.nowTs, input.expiryTs);
}

/**
 * Model reference premium for a series (`modelPremium`).
 * Pure and deterministic. Output is a ROUGH MODEL ESTIMATE for display —
 * label it as such and record `engineVersion` with every displayed quote.
 */
export function modelPremium(input: ModelPremiumInput): ModelPremiumResult {
  const rate = input.rate ?? DEFAULT_RISK_FREE_RATE;
  const iv = effectiveVol(input);
  const premium = bsPrice(input.kind, input.spot, input.strike, iv, input.nowTs, input.expiryTs, rate);
  const delta = bsDelta(input.kind, input.spot, input.strike, iv, input.nowTs, input.expiryTs, rate);
  return { premium, iv, delta, engineVersion: ENGINE_VERSION };
}

export interface SuggestedStrikeInput {
  spot: number;
  asset: Asset | (string & {});
  expiryTs: number;
  nowTs: number;
  kind: OptionKind;
  /** Target |delta| in (0, 0.5]. Default 0.15 (~15-delta). */
  targetDelta?: number;
  realizedVol?: number;
  historyRows?: readonly PriceRow[];
  earningsDates?: readonly number[];
  rate?: number;
}

/**
 * Suggested default strike: the strike whose Black-Scholes |delta| equals
 * `targetDelta` (default 0.15) under the same vol pipeline as modelPremium.
 * OTM by construction: above spot for calls, below spot for puts.
 *
 * Returns the RAW solution — rounding to the venue's strike grid (e.g.
 * $2.50/$5 increments) is a UI concern, not a model concern.
 *
 * Solved by bisection: call |delta| = N(d1) is strictly decreasing in K and
 * put |delta| = N(−d1) strictly increasing, so the root is unique and
 * bisection converges unconditionally once bracketed.
 */
export function suggestedStrike(input: SuggestedStrikeInput): number {
  const targetDelta = input.targetDelta ?? DEFAULT_TARGET_DELTA;
  if (!(targetDelta > 0 && targetDelta <= 0.5)) {
    throw new RangeError(`targetDelta must be in (0, 0.5], got ${targetDelta}`);
  }
  if (!Number.isFinite(input.spot) || input.spot <= 0) {
    throw new RangeError(`spot must be positive and finite, got ${input.spot}`);
  }
  const rate = input.rate ?? DEFAULT_RISK_FREE_RATE;
  const vol = effectiveVol(input);

  const absDelta = (strike: number): number =>
    Math.abs(bsDelta(input.kind, input.spot, strike, vol, input.nowTs, input.expiryTs, rate));

  // |delta| is monotone in strike: decreasing for calls, increasing for puts.
  // Bracket [lo, hi] so the target is attainable inside it.
  let lo = input.spot * 1e-3;
  let hi = input.spot * 1e3;
  const decreasing = input.kind === "call";
  const atLo = absDelta(lo);
  const atHi = absDelta(hi);
  const bracketed = decreasing
    ? atLo >= targetDelta && atHi <= targetDelta
    : atLo <= targetDelta && atHi >= targetDelta;
  if (!bracketed) {
    throw new RangeError(
      `suggestedStrike: target delta ${targetDelta} not attainable (vol=${vol}, tenor=${
        input.expiryTs - input.nowTs
      }s)`,
    );
  }

  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    const d = absDelta(mid);
    if (Math.abs(d - targetDelta) <= 1e-9) return mid;
    const tooHighDelta = d > targetDelta;
    // Call: delta too high -> strike too low -> move lo up.
    // Put:  delta too high -> strike too high -> move hi down.
    if (decreasing === tooHighDelta) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

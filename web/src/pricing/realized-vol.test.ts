import { describe, expect, it } from "vitest";
import { SECONDS_PER_YEAR } from "./black-scholes";
import {
  DEFAULT_VOL_WINDOW_SECONDS,
  realizedVol,
  type PriceRow,
} from "./realized-vol";

/** Deterministic 32-bit PRNG (mulberry32) — keeps the test reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard normal via Box-Muller on the seeded PRNG. */
function makeGaussian(seed: number): () => number {
  const rand = mulberry32(seed);
  return () => {
    let u = 0;
    while (u === 0) u = rand();
    const v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
}

/** Constant-vol GBM path sampled every stepSeconds. */
function gbmRows(opts: {
  seed: number;
  sigma: number;
  startTs: number;
  steps: number;
  stepSeconds: number;
  startPrice?: number;
}): PriceRow[] {
  const gauss = makeGaussian(opts.seed);
  const dt = opts.stepSeconds / SECONDS_PER_YEAR;
  const rows: PriceRow[] = [{ ts: opts.startTs, price: opts.startPrice ?? 150 }];
  for (let i = 1; i <= opts.steps; i++) {
    const prev = rows[i - 1]!;
    const z = gauss();
    const logReturn = -0.5 * opts.sigma * opts.sigma * dt + opts.sigma * Math.sqrt(dt) * z;
    rows.push({ ts: prev.ts + opts.stepSeconds, price: prev.price * Math.exp(logReturn) });
  }
  return rows;
}

const START = 1_780_000_000;

describe("realizedVol", () => {
  it("recovers the input vol from a synthetic constant-vol series (within tolerance)", () => {
    // 10-minute sampling over 14 days -> 2016 returns; sampling error of a
    // quadratic-variation estimate is ~ sigma / sqrt(2N) ~ 1.6% relative.
    for (const [seed, sigma] of [
      [1, 0.25],
      [2, 0.5],
      [3, 1.0],
    ] as const) {
      const rows = gbmRows({ seed, sigma, startTs: START, steps: 2016, stepSeconds: 600 });
      const estimate = realizedVol(rows);
      expect(Math.abs(estimate - sigma) / sigma).toBeLessThan(0.05);
    }
  });

  it("recovers vol under irregular sampling (random gaps)", () => {
    // Build an irregular series by dropping ~2/3 of the samples of a dense
    // path: the estimator normalizes by elapsed time, so it should still
    // recover sigma. (Dropping rows compounds the intermediate returns,
    // which is exactly what a deviation-triggered feed does.)
    const sigma = 0.5;
    const dense = gbmRows({ seed: 7, sigma, startTs: START, steps: 6048, stepSeconds: 200 });
    const keep = mulberry32(99);
    const sparse = dense.filter((_, i) => i === 0 || i === dense.length - 1 || keep() < 0.33);
    const estimate = realizedVol(sparse);
    expect(Math.abs(estimate - sigma) / sigma).toBeLessThan(0.05);
  });

  it("returns 0 for a constant-price series", () => {
    const rows: PriceRow[] = Array.from({ length: 100 }, (_, i) => ({
      ts: START + i * 600,
      price: 150,
    }));
    expect(realizedVol(rows)).toBe(0);
  });

  it("only uses rows inside the window (old regime excluded)", () => {
    // 30 days of high-vol history followed by 14 days of low vol: the
    // default 14d window must only see the low-vol regime.
    const oldRegime = gbmRows({ seed: 11, sigma: 2.0, startTs: START, steps: 4320, stepSeconds: 600 });
    const lastOld = oldRegime[oldRegime.length - 1]!;
    const newRegime = gbmRows({
      seed: 12,
      sigma: 0.2,
      startTs: lastOld.ts,
      steps: 2016,
      stepSeconds: 600,
      startPrice: lastOld.price,
    });
    const combined = [...oldRegime, ...newRegime];
    const estimate = realizedVol(combined);
    expect(Math.abs(estimate - 0.2) / 0.2).toBeLessThan(0.06);
  });

  it("respects an explicit endTs (no lookahead past nowTs)", () => {
    const rows = gbmRows({ seed: 21, sigma: 0.4, startTs: START, steps: 2016, stepSeconds: 600 });
    const midTs = rows[1008]!.ts;
    const withLookahead = realizedVol(rows, { endTs: midTs, windowSeconds: 7 * 86_400 });
    const truncated = realizedVol(rows.slice(0, 1009), { windowSeconds: 7 * 86_400 });
    expect(withLookahead).toBe(truncated);
  });

  it("is order-insensitive and ignores duplicate timestamps and bad prices", () => {
    const rows = gbmRows({ seed: 31, sigma: 0.4, startTs: START, steps: 500, stepSeconds: 600 });
    const messy: PriceRow[] = [
      ...rows.slice().reverse(),
      { ts: rows[10]!.ts, price: rows[10]!.price }, // duplicate ts
      { ts: START + 50, price: 0 }, // non-positive price
      { ts: START + 51, price: Number.NaN }, // non-finite price
    ];
    expect(realizedVol(messy)).toBeCloseTo(realizedVol(rows), 12);
  });

  it("throws on insufficient data", () => {
    expect(() => realizedVol([])).toThrow(RangeError);
    expect(() =>
      realizedVol([
        { ts: START, price: 150 },
        { ts: START + 600, price: 151 },
      ]),
    ).toThrow(RangeError);
    // enough rows, but all outside the window
    const stale = gbmRows({ seed: 41, sigma: 0.4, startTs: START, steps: 100, stepSeconds: 600 });
    expect(() =>
      realizedVol(stale, { endTs: START + 100 * 600 + DEFAULT_VOL_WINDOW_SECONDS * 2 }),
    ).toThrow(RangeError);
  });
});

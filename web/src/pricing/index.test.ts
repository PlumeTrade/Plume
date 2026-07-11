import { describe, expect, it } from "vitest";
import {
  bsDelta,
  DEFAULT_TARGET_DELTA,
  ENGINE_VERSION,
  modelPremium,
  suggestedStrike,
  type PriceRow,
} from "./index";

// Fixed anchors (unix seconds, UTC). 2026-07-06 is a Monday.
const MON = Math.floor(Date.UTC(2026, 6, 6) / 1000);
const SAT = Math.floor(Date.UTC(2026, 6, 4) / 1000);
const DAY = 86_400;
const WEEK = 7 * DAY;

const base = {
  spot: 150,
  strike: 160,
  expiryTs: MON + WEEK,
  nowTs: MON,
  asset: "NVDA",
  kind: "call" as const,
  realizedVol: 0.45,
};

describe("modelPremium", () => {
  it("returns a stamped, plausible quote", () => {
    const q = modelPremium(base);
    expect(q.engineVersion).toBe(ENGINE_VERSION);
    expect(ENGINE_VERSION).toBe("qe-0.1.0");
    expect(q.premium).toBeGreaterThan(0);
    expect(q.premium).toBeLessThan(base.spot);
    expect(q.iv).toBeGreaterThan(0);
    expect(q.delta).toBeGreaterThan(0);
    expect(q.delta).toBeLessThan(1);
  });

  it("is deterministic: identical inputs give identical outputs", () => {
    expect(modelPremium(base)).toEqual(modelPremium(base));
  });

  it("earnings uplift raises iv and premium when a date is in the life (on/off)", () => {
    const off = modelPremium({ ...base, earningsDates: [] });
    const on = modelPremium({ ...base, earningsDates: [MON + 3 * DAY] });
    expect(on.iv).toBeGreaterThan(off.iv);
    expect(on.premium).toBeGreaterThan(off.premium);
    const missed = modelPremium({ ...base, earningsDates: [MON + WEEK + DAY] });
    expect(missed.premium).toBe(off.premium);
  });

  it("shipped calendar is empty, so named assets price without uplift today", () => {
    const nvda = modelPremium(base);
    const unknown = modelPremium({ ...base, asset: "ZZZZ" });
    expect(nvda.premium).toBe(unknown.premium);
  });

  it("weekend haircut reduces effective vol for a weekend-only life", () => {
    const weekend = modelPremium({
      ...base,
      nowTs: SAT,
      expiryTs: SAT + 2 * DAY,
    });
    expect(weekend.iv).toBeLessThan(base.realizedVol);
    // and a full generic week is haircut-neutral
    expect(modelPremium(base).iv).toBeCloseTo(base.realizedVol, 12);
  });

  it("prices puts and respects put-call parity through the same pipeline", () => {
    const call = modelPremium(base);
    const put = modelPremium({ ...base, kind: "put" });
    expect(put.premium).toBeGreaterThan(0);
    expect(put.delta).toBeLessThan(0);
    // parity with the shared effective vol and default rate 0.05
    const T = WEEK / (365 * DAY);
    expect(call.premium - put.premium).toBeCloseTo(
      base.spot - base.strike * Math.exp(-0.05 * T),
      6,
    );
  });

  it("estimates vol from historyRows when realizedVol is absent, ignoring lookahead", () => {
    // 1%-per-10-min alternating series: nonzero, fully deterministic vol.
    const rows: PriceRow[] = Array.from({ length: 2016 }, (_, i) => ({
      ts: MON - 14 * DAY + i * 600,
      price: 150 * (i % 2 === 0 ? 1 : 1.01),
    }));
    const future: PriceRow[] = [{ ts: MON + DAY, price: 300 }]; // after nowTs — must be ignored
    const { realizedVol: _omit, ...noVol } = base;
    const q = modelPremium({ ...noVol, historyRows: rows });
    const qWithFuture = modelPremium({ ...noVol, historyRows: [...rows, ...future] });
    expect(q.premium).toBeGreaterThan(0);
    expect(qWithFuture.premium).toBe(q.premium);
  });

  it("realizedVol param takes precedence over historyRows", () => {
    const rows: PriceRow[] = Array.from({ length: 10 }, (_, i) => ({
      ts: MON - DAY + i * 600,
      price: 150 * (i % 2 === 0 ? 1 : 1.05),
    }));
    const q = modelPremium({ ...base, historyRows: rows });
    expect(q).toEqual(modelPremium(base));
  });

  it("refuses to invent a volatility and rejects expired options", () => {
    const { realizedVol: _omit, ...noVol } = base;
    expect(() => modelPremium(noVol)).toThrow(/realizedVol or historyRows/);
    expect(() => modelPremium({ ...base, expiryTs: base.nowTs })).toThrow(RangeError);
  });
});

describe("suggestedStrike", () => {
  const strikeBase = {
    spot: 150,
    asset: "NVDA",
    expiryTs: MON + WEEK,
    nowTs: MON,
    realizedVol: 0.45,
  };

  it("converges to the default 0.15-delta strike for calls (OTM, above spot)", () => {
    const strike = suggestedStrike({ ...strikeBase, kind: "call" });
    expect(strike).toBeGreaterThan(strikeBase.spot);
    const { delta, iv } = modelPremium({ ...strikeBase, kind: "call", strike });
    expect(Math.abs(delta)).toBeCloseTo(DEFAULT_TARGET_DELTA, 6);
    // cross-check against bsDelta directly with the pipeline vol
    expect(
      bsDelta("call", strikeBase.spot, strike, iv, strikeBase.nowTs, strikeBase.expiryTs, 0.05),
    ).toBeCloseTo(0.15, 6);
  });

  it("converges for puts (OTM, below spot, |delta| = target)", () => {
    const strike = suggestedStrike({ ...strikeBase, kind: "put" });
    expect(strike).toBeLessThan(strikeBase.spot);
    const { delta } = modelPremium({ ...strikeBase, kind: "put", strike });
    expect(Math.abs(delta)).toBeCloseTo(DEFAULT_TARGET_DELTA, 6);
  });

  it("honors a custom targetDelta and converges across tenors and vols", () => {
    for (const target of [0.1, 0.25, 0.5]) {
      for (const days of [2, 7, 30]) {
        for (const vol of [0.2, 0.45, 1.0]) {
          const strike = suggestedStrike({
            ...strikeBase,
            kind: "call",
            targetDelta: target,
            expiryTs: MON + days * DAY,
            realizedVol: vol,
          });
          const { delta } = modelPremium({
            ...strikeBase,
            kind: "call",
            strike,
            expiryTs: MON + days * DAY,
            realizedVol: vol,
          });
          expect(Math.abs(delta)).toBeCloseTo(target, 5);
        }
      }
    }
  });

  it("is deterministic and validates targetDelta", () => {
    const a = suggestedStrike({ ...strikeBase, kind: "call" });
    const b = suggestedStrike({ ...strikeBase, kind: "call" });
    expect(a).toBe(b);
    expect(() => suggestedStrike({ ...strikeBase, kind: "call", targetDelta: 0 })).toThrow(
      RangeError,
    );
    expect(() => suggestedStrike({ ...strikeBase, kind: "call", targetDelta: 0.6 })).toThrow(
      RangeError,
    );
  });
});

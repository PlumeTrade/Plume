import { describe, expect, it } from "vitest";
import {
  bsDelta,
  bsPrice,
  impliedVol,
  normCdf,
  SECONDS_PER_YEAR,
} from "./black-scholes";

const NOW = 1_780_000_000; // arbitrary fixed unix-seconds anchor
const WEEK = 7 * 86_400;

describe("normCdf", () => {
  it("matches known values", () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 7);
    expect(normCdf(1.96)).toBeCloseTo(0.975, 3);
    expect(normCdf(-1.96)).toBeCloseTo(0.025, 3);
    expect(normCdf(6)).toBeCloseTo(1, 7);
    expect(normCdf(-6)).toBeCloseTo(0, 7);
  });
});

describe("bsPrice", () => {
  it("satisfies put-call parity C - P = S - K*exp(-rT) across a grid", () => {
    const rate = 0.05;
    for (const spot of [50, 150, 400]) {
      for (const strike of [0.7, 1.0, 1.3].map((m) => spot * m)) {
        for (const tenorDays of [1, 7, 30, 365]) {
          for (const vol of [0.1, 0.45, 1.2]) {
            const expiry = NOW + tenorDays * 86_400;
            const call = bsPrice("call", spot, strike, vol, NOW, expiry, rate);
            const put = bsPrice("put", spot, strike, vol, NOW, expiry, rate);
            const T = (expiry - NOW) / SECONDS_PER_YEAR;
            const parity = spot - strike * Math.exp(-rate * T);
            expect(call - put).toBeCloseTo(parity, 6);
          }
        }
      }
    }
  });

  it("matches the script/premium.js reference case (S=150 K=160 7d iv=0.45 r=0.05)", () => {
    // node script/premium.js 150 160 7 0.45 -> $0.7732, delta 0.161
    const expiry = NOW + 7 * 86_400;
    expect(bsPrice("call", 150, 160, 0.45, NOW, expiry, 0.05)).toBeCloseTo(0.7732, 4);
    expect(bsDelta("call", 150, 160, 0.45, NOW, expiry, 0.05)).toBeCloseTo(0.161, 3);
  });

  it("is monotonically increasing in vol (calls and puts)", () => {
    const expiry = NOW + WEEK;
    for (const kind of ["call", "put"] as const) {
      let prev = -Infinity;
      for (const vol of [0.05, 0.1, 0.2, 0.4, 0.8, 1.6, 3.2]) {
        const price = bsPrice(kind, 150, 155, vol, NOW, expiry, 0.05);
        expect(price).toBeGreaterThan(prev);
        prev = price;
      }
    }
  });

  it("is monotonically increasing in time to expiry (r=0, calls and puts)", () => {
    for (const kind of ["call", "put"] as const) {
      let prev = -Infinity;
      for (const days of [1, 3, 7, 14, 30, 90]) {
        const price = bsPrice(kind, 150, 155, 0.45, NOW, NOW + days * 86_400, 0);
        expect(price).toBeGreaterThan(prev);
        prev = price;
      }
    }
  });

  it("calls are increasing in time even with r > 0", () => {
    let prev = -Infinity;
    for (const days of [1, 7, 30, 180]) {
      const price = bsPrice("call", 150, 155, 0.45, NOW, NOW + days * 86_400, 0.05);
      expect(price).toBeGreaterThan(prev);
      prev = price;
    }
  });

  it("returns intrinsic value at or past expiry", () => {
    expect(bsPrice("call", 170, 160, 0.45, NOW, NOW)).toBe(10);
    expect(bsPrice("call", 150, 160, 0.45, NOW, NOW - 1)).toBe(0);
    expect(bsPrice("put", 150, 160, 0.45, NOW, NOW)).toBe(10);
    expect(bsPrice("put", 170, 160, 0.45, NOW, NOW - 1)).toBe(0);
  });

  it("stays above intrinsic and below spot (calls) before expiry", () => {
    const expiry = NOW + WEEK;
    for (const strike of [100, 150, 200]) {
      const call = bsPrice("call", 150, strike, 0.45, NOW, expiry, 0.05);
      expect(call).toBeGreaterThanOrEqual(Math.max(0, 150 - strike));
      expect(call).toBeLessThan(150);
    }
  });

  it("rejects non-positive spot/strike", () => {
    expect(() => bsPrice("call", 0, 160, 0.45, NOW, NOW + WEEK)).toThrow(RangeError);
    expect(() => bsPrice("call", 150, -1, 0.45, NOW, NOW + WEEK)).toThrow(RangeError);
  });
});

describe("bsDelta", () => {
  it("bounds: call in (0,1), put in (-1,0); call - put = 1", () => {
    const expiry = NOW + WEEK;
    for (const strike of [120, 150, 190]) {
      const call = bsDelta("call", 150, strike, 0.45, NOW, expiry, 0.05);
      const put = bsDelta("put", 150, strike, 0.45, NOW, expiry, 0.05);
      expect(call).toBeGreaterThan(0);
      expect(call).toBeLessThan(1);
      expect(put).toBeGreaterThan(-1);
      expect(put).toBeLessThan(0);
      expect(call - put).toBeCloseTo(1, 10);
    }
  });
});

describe("impliedVol", () => {
  it("round-trips a known premium (calls and puts, ITM/ATM/OTM)", () => {
    const expiry = NOW + WEEK;
    for (const kind of ["call", "put"] as const) {
      for (const strike of [130, 150, 175]) {
        for (const trueVol of [0.2, 0.45, 1.1]) {
          const premium = bsPrice(kind, 150, strike, trueVol, NOW, expiry, 0.05);
          const solved = impliedVol(kind, premium, 150, strike, NOW, expiry, 0.05);
          expect(solved).toBeCloseTo(trueVol, 6);
        }
      }
    }
  });

  it("rejects premiums below intrinsic or above the max-vol price", () => {
    const expiry = NOW + WEEK;
    // deep ITM call priced below intrinsic value
    expect(() => impliedVol("call", 1, 200, 150, NOW, expiry, 0.05)).toThrow(RangeError);
    // above the vol=IV_MAX price (call premium can never reach spot)
    expect(() => impliedVol("call", 149.99, 150, 150, NOW, expiry, 0.05)).toThrow(RangeError);
  });

  it("rejects expired options", () => {
    expect(() => impliedVol("call", 1, 150, 160, NOW, NOW)).toThrow(RangeError);
  });
});

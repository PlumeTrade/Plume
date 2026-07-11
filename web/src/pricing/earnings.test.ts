import { describe, expect, it } from "vitest";
import {
  DEFAULT_EARNINGS_UPLIFT_FACTOR,
  EARNINGS_DATES,
  earningsUplift,
} from "./earnings";

const NOW = 1_780_000_000;
const WEEK = 7 * 86_400;

describe("earningsUplift", () => {
  it("uplifts vol when an earnings date falls inside the option's life", () => {
    const vol = 0.45;
    const uplifted = earningsUplift(vol, NOW, NOW + WEEK, [NOW + 3 * 86_400]);
    expect(uplifted).toBeCloseTo(vol * DEFAULT_EARNINGS_UPLIFT_FACTOR, 12);
    expect(uplifted).toBeGreaterThan(vol);
  });

  it("leaves vol unchanged when no earnings date is in the life (on/off)", () => {
    const vol = 0.45;
    expect(earningsUplift(vol, NOW, NOW + WEEK, [])).toBe(vol);
    expect(earningsUplift(vol, NOW, NOW + WEEK, [NOW - 86_400])).toBe(vol); // already passed
    expect(earningsUplift(vol, NOW, NOW + WEEK, [NOW + WEEK + 1])).toBe(vol); // after expiry
  });

  it("boundary semantics: at expiry counts, at nowTs does not", () => {
    const vol = 0.45;
    expect(earningsUplift(vol, NOW, NOW + WEEK, [NOW + WEEK])).toBeGreaterThan(vol);
    expect(earningsUplift(vol, NOW, NOW + WEEK, [NOW])).toBe(vol);
  });

  it("applies the multiplier once even with multiple earnings in the life", () => {
    const vol = 0.45;
    const one = earningsUplift(vol, NOW, NOW + 200 * 86_400, [NOW + 30 * 86_400]);
    const two = earningsUplift(vol, NOW, NOW + 200 * 86_400, [
      NOW + 30 * 86_400,
      NOW + 120 * 86_400,
    ]);
    expect(two).toBe(one);
  });

  it("supports a custom factor and rejects factors < 1", () => {
    expect(earningsUplift(0.4, NOW, NOW + WEEK, [NOW + 1], 2)).toBeCloseTo(0.8, 12);
    expect(() => earningsUplift(0.4, NOW, NOW + WEEK, [NOW + 1], 0.9)).toThrow(RangeError);
  });

  it("ships an (empty, operator-maintained) calendar for every curated asset", () => {
    for (const asset of ["NVDA", "TSLA", "SPY", "AAPL"] as const) {
      expect(EARNINGS_DATES[asset]).toEqual([]);
    }
  });
});

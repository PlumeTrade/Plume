import { describe, expect, it } from "vitest";
import {
  BASELINE_MARKET_SHARE,
  MARKET_CLOSE_UTC_SECONDS,
  MARKET_OPEN_UTC_SECONDS,
  marketSecondsBetween,
  OFF_HOURS_VARIANCE_WEIGHT,
  weekendHaircut,
  weekendHaircutFactor,
} from "./haircut";

// Fixed anchors (unix seconds, UTC). 2026-07-06 is a Monday.
const MON = Math.floor(Date.UTC(2026, 6, 6) / 1000);
const SAT = Math.floor(Date.UTC(2026, 6, 4) / 1000);
const DAY = 86_400;
const SESSION = 6.5 * 3600;

describe("marketSecondsBetween", () => {
  it("full generic week = 5 sessions of 6.5h", () => {
    expect(marketSecondsBetween(MON, MON + 7 * DAY)).toBe(5 * SESSION);
  });

  it("weekend contains zero market seconds", () => {
    expect(marketSecondsBetween(SAT, SAT + 2 * DAY)).toBe(0);
  });

  it("a single full weekday contains exactly one session", () => {
    expect(marketSecondsBetween(MON, MON + DAY)).toBe(SESSION);
  });

  it("clips partial overlap with the session window", () => {
    const open = MON + MARKET_OPEN_UTC_SECONDS;
    const close = MON + MARKET_CLOSE_UTC_SECONDS;
    expect(marketSecondsBetween(open, close)).toBe(SESSION);
    expect(marketSecondsBetween(open + 3600, close)).toBe(SESSION - 3600);
    expect(marketSecondsBetween(MON, open + 1800)).toBe(1800);
    expect(marketSecondsBetween(close, MON + DAY)).toBe(0); // after close only
  });

  it("returns 0 for empty or inverted ranges", () => {
    expect(marketSecondsBetween(MON, MON)).toBe(0);
    expect(marketSecondsBetween(MON + DAY, MON)).toBe(0);
  });

  it("baseline share constant matches the window definition", () => {
    expect(BASELINE_MARKET_SHARE).toBeCloseTo(5 * SESSION / (7 * DAY), 12);
  });
});

describe("weekendHaircutFactor / weekendHaircut", () => {
  it("is exactly neutral over a full generic week", () => {
    expect(weekendHaircutFactor(MON, MON + 7 * DAY)).toBeCloseTo(1, 12);
    expect(weekendHaircut(0.45, MON, MON + 7 * DAY)).toBeCloseTo(0.45, 12);
  });

  it("reduces effective vol for a weekend-only life", () => {
    const vol = 0.45;
    const haircutVol = weekendHaircut(vol, SAT, SAT + 2 * DAY);
    expect(haircutVol).toBeLessThan(vol);
    // Pure closed-market life: factor = sqrt(w / (b + w(1-b)))
    const w = OFF_HOURS_VARIANCE_WEIGHT;
    const b = BASELINE_MARKET_SHARE;
    expect(weekendHaircutFactor(SAT, SAT + 2 * DAY)).toBeCloseTo(
      Math.sqrt(w / (b + w * (1 - b))),
      12,
    );
  });

  it("reduces effective vol for the Friday-close -> Monday weekly leg", () => {
    const friClose = SAT - DAY + MARKET_CLOSE_UTC_SECONDS; // Friday 20:00 UTC
    const monOpen = MON + MARKET_OPEN_UTC_SECONDS;
    expect(weekendHaircutFactor(friClose, monOpen)).toBeLessThan(1);
  });

  it("uplifts (>1) a market-hours-only life", () => {
    const open = MON + MARKET_OPEN_UTC_SECONDS;
    const close = MON + MARKET_CLOSE_UTC_SECONDS;
    expect(weekendHaircutFactor(open, close)).toBeGreaterThan(1);
  });

  it("never haircuts to zero (off-hours weight keeps gap risk priced)", () => {
    expect(weekendHaircutFactor(SAT, SAT + 2 * DAY)).toBeGreaterThan(0.5);
  });

  it("rejects empty lives and negative vol", () => {
    expect(() => weekendHaircutFactor(MON, MON)).toThrow(RangeError);
    expect(() => weekendHaircut(-0.1, MON, MON + DAY)).toThrow(RangeError);
  });
});

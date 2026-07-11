#!/usr/bin/env node
// Black-Scholes call pricer for quoting writeAndList premiums.
//
//   node script/premium.js <spot> <strike> <daysToExpiry> <impliedVol> [rate]
//   node script/premium.js 150 160 7 0.45
//
// NOTE on vol for 24/7 tokenized stocks: annualize using 365 calendar days
// (the chain never closes) but remember realized vol clusters in NYSE hours.
// Start by quoting ABOVE listed-market IV for the same tenor — you are also
// selling weekend gap risk that Deribit-style crypto pricing knows well but
// equity vol surfaces don't. Widen until flow tells you otherwise.

function cnd(x) {
  const a1 = 0.31938153, a2 = -0.356563782, a3 = 1.781477937,
        a4 = -1.821255978, a5 = 1.330274429;
  const L = Math.abs(x);
  const k = 1 / (1 + 0.2316419 * L);
  let w = 1 - (1 / Math.sqrt(2 * Math.PI)) * Math.exp(-L * L / 2) *
    (a1 * k + a2 * k ** 2 + a3 * k ** 3 + a4 * k ** 4 + a5 * k ** 5);
  return x < 0 ? 1 - w : w;
}

function bsCall(S, K, T, sigma, r) {
  if (T <= 0) return Math.max(0, S - K);
  const d1 = (Math.log(S / K) + (r + sigma * sigma / 2) * T) / (sigma * Math.sqrt(T));
  const d2 = d1 - sigma * Math.sqrt(T);
  return S * cnd(d1) - K * Math.exp(-r * T) * cnd(d2);
}

const [S, K, days, iv, r = 0.05] = process.argv.slice(2).map(Number);
if (!S || !K || !days || !iv) {
  console.error("usage: node premium.js <spot> <strike> <days> <iv> [rate]");
  process.exit(1);
}
const T = days / 365;
const px = bsCall(S, K, T, iv, r);
const d1 = (Math.log(S / K) + (r + iv * iv / 2) * T) / (iv * Math.sqrt(T));

console.log(`BS call price:        $${px.toFixed(4)} per option (on 1 token)`);
console.log(`Delta:                ${cnd(d1).toFixed(3)}`);
console.log(`premiumPerOption arg: ${BigInt(Math.round(px * 1e6)) * 10n ** 12n} (USDG wei, 18dp)`);
console.log(`Annualized yield if OTM: ${((px / S) * (365 / days) * 100).toFixed(1)}% on collateral`);

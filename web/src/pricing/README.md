# Plume quote engine (`web/src/pricing/`)

Standalone, pure-TypeScript pricing library for Plume's one-click UX.
No React, no UI, no runtime dependencies — import the `.ts` files directly.

> **ROUGH MODEL ESTIMATES FOR DISPLAY ONLY.**
> Every number this library produces is UX reference data: "rough estimate"
> labels on the board, ">2× model" deviation flags, suggested strikes,
> projected APY. **Solvency never depends on model correctness** — by
> design, the protocol is fully collateralized on-chain regardless of what this
> engine says. Never feed these outputs into collateral, settlement, or
> payout logic.

## Design rules

- **Pure & deterministic.** No `Date.now()`, no clocks, no I/O anywhere.
  All times are explicit unix-second parameters — same inputs, same quote,
  forever. This is what makes the engine unit-testable and quotes auditable.
- **Versioned.** `ENGINE_VERSION` (currently `qe-0.1.0`) is stamped on every
  `modelPremium` result. Record it with every displayed quote; bump it on
  ANY model-behavior change.
- **Zero deps.** Only `vitest` as a dev dependency (declared in the repo
  root `package.json`).

## Usage

```ts
import {
  modelPremium,
  suggestedStrike,
  ENGINE_VERSION,
  type PriceRow,
} from "./pricing"; // e.g. from web/src: import { modelPremium } from "./pricing"

const nowTs = Math.floor(Date.now() / 1000); // clock lives in the CALLER, not the engine
const expiryTs = nowTs + 7 * 86_400;
const historyRows: PriceRow[] = feedHistory; // {ts, price}[] from the feed-history fetcher

// Reference premium for an existing series
const quote = modelPremium({
  spot: 150,
  strike: 160,
  expiryTs,
  nowTs,
  asset: "NVDA",
  kind: "call",
  historyRows, // or realizedVol: 0.45 to supply vol directly
});
// -> { premium, iv, delta, engineVersion: "qe-0.1.0" }

// Default strike for the one-click Earn flow (~15-delta weekly)
const strike = suggestedStrike({
  spot: 150,
  asset: "NVDA",
  expiryTs,
  nowTs,
  kind: "call",
  historyRows, // targetDelta defaults to 0.15
});
```

## Modules

| File | What it does | Key assumptions (each file's header has the full list) |
| --- | --- | --- |
| `black-scholes.ts` | Call/put price, delta, implied-vol bisection solver. Math ported from `script/premium.js`, generalized to puts. | European BS as a *display* anchor for Plume's American options; calendar-365d annualization; flat rate (default 0.05); no dividends. |
| `realized-vol.ts` | Annualized realized vol from feed history rows `{ts, price}[]`. | Quadratic-variation estimator for irregular sampling: `σ = sqrt(Σr² / Σdt × secondsPerYear)`; zero drift; default 14-day window. |
| `earnings.ts` | Per-asset earnings calendar + crude flat vol multiplier (×1.4) when an earnings date falls inside the option's life. | **The calendar ships EMPTY and must be maintained by the operator** — stale dates silently misprice earnings weeks (a fixed IV mislabels correctly-priced earnings options as scams). SPY stays empty (ETF, no earnings). |
| `haircut.ts` | Weekend/overnight vol haircut for 24/7 tokens whose underlying equity trades ~6.5 h/day. | Effective variance time = market-hours share, softened by an off-hours variance weight (0.25): `factor = sqrt((f + w(1−f)) / (b + w(1−b)))`, neutral over a generic full week. Crude on purpose (no DST, no holidays); refine from calibration data. |
| `index.ts` | Public API: `modelPremium(...)`, `suggestedStrike(...)`, `ENGINE_VERSION`, re-exports. | Pipeline: realized vol → earnings uplift → weekend haircut → Black-Scholes. |

## Volatility inputs

`modelPremium`/`suggestedStrike` take **either** `realizedVol` (annualized,
calendar-365d basis) **or** `historyRows` (`{ts: unixSeconds, price: number}[]`,
the shape the feed-history fetcher (script/feed-history.ts) persists; rows after `nowTs` are
ignored — no lookahead). If neither is provided the engine **throws** rather
than invent a volatility.

## Tests

```sh
npm run test:pricing                     # vitest, colocated *.test.ts
npx tsc --noEmit -p web/src/pricing      # strict typecheck for this library
```

Covered: put-call parity · monotonicity in vol and time · delta-target
convergence (calls/puts, custom targets, tenor×vol grid) · earnings uplift
on/off + boundaries · haircut neutrality/reduction/uplift cases · IV solver
round-trips · realized vol recovers a synthetic constant-vol GBM (seeded,
irregular sampling included) within tolerance.

## Operator checklist

1. **Maintain `EARNINGS_DATES` in `earnings.ts` every quarter.** Empty arrays
   mean "no uplift ever", which is wrong every quarter for NVDA/TSLA/AAPL.
2. Bump `ENGINE_VERSION` whenever a formula, constant, or default changes.
3. Revisit `OFF_HOURS_VARIANCE_WEIGHT` and `DEFAULT_EARNINGS_UPLIFT_FACTOR`
   once calibration data (model IV vs realized vs pool prices) exists.

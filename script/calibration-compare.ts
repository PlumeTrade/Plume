/**
 * calibration-compare.ts — weekly comparison job: model premium vs realized
 * outcomes vs pool prices (when they exist), from validation/calibration-log.json
 * (see calibration-log.ts for the record schema).
 *
 * For every series with an expiry-outcome record, pairs it with its listing/
 * fill records and reports, per series and in aggregate:
 *   - listed premium vs model premium (deviation, in bps of model);
 *   - realized payoutPerOption vs collected premium (writer edge per option);
 *   - model premium vs realized payout (was the model biased?);
 *   - pool price at expiry when recorded.
 * All arithmetic in bigint wei; display in quote units only at print time.
 *
 * Usage: npx tsx script/calibration-compare.ts [--json]
 * Exit 0 always (reporting tool, not a gate).
 */
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { readJsonFile } from "./lib/json-store";
import type { CalibrationRecord } from "./calibration-log";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PATH = resolve(REPO_ROOT, "validation", "calibration-log.json");

interface SeriesReport {
  seriesId: string;
  underlyingSymbol: string;
  kind: string;
  strike: string;
  expiry: number;
  listings: number;
  fills: number;
  filledOptions: string; // 1e18-scaled
  avgListedPremium: string | null; // quote wei per option, weighted by amount
  avgModelPremium: string | null;
  listedVsModelBps: number | null; // (listed-model)/model in bps
  payoutPerOption: string | null;
  premiumMinusPayout: string | null; // writer edge per option (quote wei; calls: NOT converted — flagged)
  poolPricePerOption: string | null;
}

function weightedAvg(pairs: Array<{ v: bigint; w: bigint }>): bigint | null {
  const totW = pairs.reduce((a, p) => a + p.w, 0n);
  if (totW === 0n) return null;
  return pairs.reduce((a, p) => a + p.v * p.w, 0n) / totW;
}

function main(): void {
  const asJson = process.argv.includes("--json");
  const records = readJsonFile<CalibrationRecord[]>(LOG_PATH, []);
  if (records.length === 0) {
    console.log(`[calibration-compare] no records in ${LOG_PATH} yet — log listings/fills/outcomes first.`);
    return;
  }

  const bySeries = new Map<string, CalibrationRecord[]>();
  for (const r of records) {
    const arr = bySeries.get(r.seriesId) ?? [];
    arr.push(r);
    bySeries.set(r.seriesId, arr);
  }

  const reports: SeriesReport[] = [];
  for (const [seriesId, recs] of bySeries) {
    const outcome = recs.find((r) => r.type === "expiry-outcome");
    const listings = recs.filter((r) => r.type === "listing");
    const fills = recs.filter((r) => r.type === "fill");
    const first = recs[0]!;

    const listedPairs = fills
      .filter((r) => r.premiumPerOption && r.amount)
      .map((r) => ({ v: BigInt(r.premiumPerOption!), w: BigInt(r.amount!) }));
    const modelPairs = [...fills, ...listings]
      .filter((r) => r.modelPremiumPerOption && r.amount)
      .map((r) => ({ v: BigInt(r.modelPremiumPerOption!), w: BigInt(r.amount!) }));

    const avgListed = weightedAvg(listedPairs);
    const avgModel = weightedAvg(modelPairs);
    const payout = outcome?.payoutPerOption ? BigInt(outcome.payoutPerOption) : null;

    reports.push({
      seriesId,
      underlyingSymbol: first.underlyingSymbol,
      kind: first.kind,
      strike: first.strike,
      expiry: first.expiry,
      listings: listings.length,
      fills: fills.length,
      filledOptions: fills.reduce((a, r) => a + BigInt(r.amount ?? "0"), 0n).toString(),
      avgListedPremium: avgListed?.toString() ?? null,
      avgModelPremium: avgModel?.toString() ?? null,
      listedVsModelBps: avgListed !== null && avgModel !== null && avgModel !== 0n ? Number(((avgListed - avgModel) * 10_000n) / avgModel) : null,
      payoutPerOption: payout?.toString() ?? null,
      // NOTE: for CALLS payout is in UNDERLYING wei while premium is in QUOTE wei —
      // comparable only after conversion at settlement spot; reported raw and flagged.
      premiumMinusPayout: avgListed !== null && payout !== null && first.kind === "put" ? (avgListed - payout).toString() : null,
      poolPricePerOption: outcome?.poolPricePerOption ?? null,
    });
  }
  reports.sort((a, b) => a.expiry - b.expiry);

  if (asJson) {
    console.log(JSON.stringify({ generatedAt: new Date().toISOString(), records: records.length, series: reports }, null, 2));
    return;
  }

  console.log(`calibration report — ${records.length} records, ${reports.length} series\n`);
  for (const r of reports) {
    console.log(`${r.underlyingSymbol} ${r.kind.toUpperCase()} K=${r.strike} exp=${new Date(r.expiry * 1000).toISOString()}`);
    console.log(`  series ${r.seriesId}`);
    console.log(`  listings ${r.listings}, fills ${r.fills}, filled ${r.filledOptions} (1e18-scaled)`);
    if (r.avgListedPremium) console.log(`  avg filled premium/option: ${r.avgListedPremium} quote wei`);
    if (r.avgModelPremium) console.log(`  avg model premium/option:  ${r.avgModelPremium} quote wei`);
    if (r.listedVsModelBps !== null) console.log(`  listed vs model:           ${r.listedVsModelBps} bps`);
    if (r.payoutPerOption !== null)
      console.log(`  realized payout/option:    ${r.payoutPerOption} ${r.kind === "call" ? "UNDERLYING wei (not quote-comparable raw)" : "quote wei"}`);
    if (r.premiumMinusPayout !== null) console.log(`  writer edge (prem-payout): ${r.premiumMinusPayout} quote wei/option`);
    if (r.poolPricePerOption) console.log(`  pool price at expiry:      ${r.poolPricePerOption}`);
    console.log("");
  }
}

main();

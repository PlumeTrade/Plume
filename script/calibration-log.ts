/**
 * calibration-log.ts — calibration logger. Appends one record per event to
 * validation/calibration-log.json (atomic JSON array; append-only by
 * convention). Feeds calibration-compare.ts (model vs realized).
 *
 * RECORD SCHEMA (versioned; bump schemaVersion on change):
 * {
 *   schemaVersion: 1,
 *   ts: number,                   // unix seconds, when logged
 *   type: "listing" | "fill" | "expiry-outcome",
 *   chainId: number,
 *   market: "0x..",               // PlumeCall/PlumePut address
 *   kind: "call" | "put",
 *   seriesId: "0x..",
 *   underlyingSymbol: string,
 *   strike: string,               // feed decimals
 *   expiry: number,               // unix seconds
 *   // listing + fill:
 *   premiumPerOption?: string,    // quote wei per 1e18 options (actual listed/filled)
 *   amount?: string,              // 1e18-scaled options
 *   modelPremiumPerOption?: string, // quote engine's price at event time
 *   modelVersion?: string,        // quote engine version that produced it
 *   spotAtEvent?: string,         // feed answer at event time (feed decimals)
 *   // expiry-outcome:
 *   settlementPrice?: string,     // feed decimals
 *   payoutPerOption?: string,     // collateral wei per 1e18 options
 *   poolPricePerOption?: string,  // DEX pool price at expiry if a pool existed
 * }
 *
 * Usage (flags mirror the schema; unknown keys rejected):
 *   npx tsx script/calibration-log.ts --type listing --chain-id 46630 \
 *     --market 0x.. --kind call --series-id 0x.. --underlying-symbol NVDA \
 *     --strike 19000000000 --expiry 1783550000 --premium-per-option 3000000 \
 *     --amount 5000000000000000000 --model-premium-per-option 2800000 \
 *     --model-version qe-0.1.0 --spot-at-event 20260835000
 */
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { appendJsonArray } from "./lib/json-store";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PATH = resolve(REPO_ROOT, "validation", "calibration-log.json");

export interface CalibrationRecord {
  schemaVersion: 1;
  ts: number;
  type: "listing" | "fill" | "expiry-outcome";
  chainId: number;
  market: string;
  kind: "call" | "put";
  seriesId: string;
  underlyingSymbol: string;
  strike: string;
  expiry: number;
  premiumPerOption?: string;
  amount?: string;
  modelPremiumPerOption?: string;
  modelVersion?: string;
  spotAtEvent?: string;
  settlementPrice?: string;
  payoutPerOption?: string;
  poolPricePerOption?: string;
}

const FLAG_TO_KEY: Record<string, keyof CalibrationRecord> = {
  "--type": "type",
  "--chain-id": "chainId",
  "--market": "market",
  "--kind": "kind",
  "--series-id": "seriesId",
  "--underlying-symbol": "underlyingSymbol",
  "--strike": "strike",
  "--expiry": "expiry",
  "--premium-per-option": "premiumPerOption",
  "--amount": "amount",
  "--model-premium-per-option": "modelPremiumPerOption",
  "--model-version": "modelVersion",
  "--spot-at-event": "spotAtEvent",
  "--settlement-price": "settlementPrice",
  "--payout-per-option": "payoutPerOption",
  "--pool-price-per-option": "poolPricePerOption",
};

const NUMERIC_KEYS = new Set<keyof CalibrationRecord>(["chainId", "expiry"]);
const REQUIRED: Array<keyof CalibrationRecord> = ["type", "chainId", "market", "kind", "seriesId", "underlyingSymbol", "strike", "expiry"];

function main(): void {
  const argv = process.argv.slice(2);
  const rec: Partial<CalibrationRecord> = { schemaVersion: 1, ts: Math.floor(Date.now() / 1000) };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]!;
    const value = argv[i + 1];
    const key = FLAG_TO_KEY[flag];
    if (!key) throw new Error(`unknown flag ${flag} (schema is fixed — see header)`);
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    (rec as Record<string, unknown>)[key] = NUMERIC_KEYS.has(key) ? Number(value) : value;
  }
  for (const k of REQUIRED) {
    if (rec[k] === undefined) throw new Error(`missing required --${k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())}`);
  }
  if (!["listing", "fill", "expiry-outcome"].includes(rec.type as string)) throw new Error(`bad --type ${rec.type}`);
  if (!["call", "put"].includes(rec.kind as string)) throw new Error(`bad --kind ${rec.kind}`);

  appendJsonArray(LOG_PATH, rec as CalibrationRecord);
  console.log(`[calibration-log] appended ${rec.type} for series ${rec.seriesId} -> ${LOG_PATH}`);
}

main();

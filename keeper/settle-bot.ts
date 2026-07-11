/**
 * settle-bot.ts — B4 settlement keeper.
 *
 * Every KEEPER_INTERVAL_MS (default 5 min):
 *   1. load markets from deployments/{CHAIN_ID}.json (frozen interface);
 *   2. discover series per market via SeriesCreated logs, walking a PERSISTED
 *      block cursor (keeper/state.json) in bounded ranges — never an
 *      unbounded scan; safe to restart at any time;
 *   3. for every known unsettled series past expiry: compute the settlement
 *      round hint off-chain (script/lib/feed.ts binary search — earliest
 *      round with updatedAt >= expiry) and call settle(seriesId, roundId);
 *   4. AlreadySettled -> mark settled, stay quiet (two-instance-safe: losing
 *      a race is success);
 *   5. per-series retry with exponential backoff on transient failures;
 *   6. LOUD alert once inside the final 2h before expiry + 24h grace for any
 *      still-unsettled series (after the grace deadline, holders can be
 *      zeroed by settleWorthlessFallback — a keeper must never let it come
 *      to that while the feed is printing).
 *
 * Idempotence: settle() is deterministic and single-shot on-chain; state.json
 * is a cache, deletable at any time (rediscovery from deployment block).
 *
 * Env: KEEPER_PRIVATE_KEY (throwaway key, gas only), RPC_URL, CHAIN_ID
 *      [KEEPER_INTERVAL_MS, KEEPER_LOG_RANGE (blocks/getLogs, default 50_000),
 *       KEEPER_STATE_PATH, DEPLOYMENTS_DIR, KEEPER_ONCE=1 for a single pass]
 */
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { existsSync } from "node:fs";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseEventLogs,
  type PublicClient,
  type WalletClient,
  type Account,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chainById, type Hex0x } from "../script/lib/chains";
import { findSettlementRound } from "../script/lib/feed";
import { plumeMarketAbi } from "../script/lib/plume-abi";
import { readJsonFile, writeJsonAtomic } from "../script/lib/json-store";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GRACE_SECONDS = 24n * 3600n;
const ALERT_WINDOW_SECONDS = 2n * 3600n;

// ------------------------------------------------------------------ deployments

interface DeploymentMarket {
  underlyingSymbol: string;
  underlying: Hex0x;
  feed: Hex0x;
  call: Hex0x;
  put: Hex0x;
  maxCollateral?: string;
}

interface DeploymentsFile {
  chainId: number;
  quote: Hex0x;
  factory: Hex0x;
  markets: DeploymentMarket[];
  /** optional, written by deploy-market.ts: first block to scan from */
  deployBlock?: number;
}

// ------------------------------------------------------------------ keeper state

interface SeriesEntry {
  seriesId: Hex0x;
  strike: string;
  expiry: number;
  settled: boolean;
}

interface MarketCursor {
  cursor: number; // next block to scan (inclusive)
  series: SeriesEntry[];
}

interface KeeperState {
  chainId: number;
  markets: Record<string, MarketCursor>; // key: market address lowercase
}

function stateKey(market: Hex0x): string {
  return market.toLowerCase();
}

// ------------------------------------------------------------------------ utils

function log(msg: string): void {
  console.log(`[keeper ${new Date().toISOString()}] ${msg}`);
}

function alertLoud(msg: string): void {
  const bar = "!".repeat(78);
  console.error(`\n${bar}\n!!! KEEPER ALERT: ${msg}\n${bar}\n`);
}

async function withBackoff<T>(label: string, attempts: number, fn: () => Promise<T>): Promise<T> {
  let delay = 2_000;
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts) throw err;
      const msg = err instanceof Error ? err.message.split("\n")[0] : String(err);
      log(`${label}: attempt ${i}/${attempts} failed (${msg}); retrying in ${delay / 1000}s`);
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 60_000);
    }
  }
}

// ------------------------------------------------------------------- discovery

async function discoverSeries(
  pub: PublicClient,
  market: Hex0x,
  mc: MarketCursor,
  headBlock: bigint,
  logRange: bigint,
): Promise<void> {
  let from = BigInt(mc.cursor);
  const known = new Set(mc.series.map((s) => s.seriesId));
  while (from <= headBlock) {
    const to = from + logRange - 1n > headBlock ? headBlock : from + logRange - 1n;
    const logs = await pub.getLogs({
      address: market,
      event: plumeMarketAbi.find((e) => e.type === "event" && e.name === "SeriesCreated") as never,
      fromBlock: from,
      toBlock: to,
    });
    const parsed = parseEventLogs({ abi: plumeMarketAbi, logs, eventName: "SeriesCreated" });
    for (const ev of parsed) {
      const sid = ev.args.seriesId as Hex0x;
      if (!known.has(sid)) {
        known.add(sid);
        mc.series.push({ seriesId: sid, strike: ev.args.strike.toString(), expiry: Number(ev.args.expiry), settled: false });
        log(`discovered series ${sid} (strike ${ev.args.strike}, expiry ${new Date(Number(ev.args.expiry) * 1000).toISOString()}) on ${market}`);
      }
    }
    from = to + 1n;
    mc.cursor = Number(from);
  }
}

// ------------------------------------------------------------------ settlement

async function settleSeries(
  pub: PublicClient,
  wallet: WalletClient,
  account: Account,
  market: Hex0x,
  feed: Hex0x,
  entry: SeriesEntry,
  nowSec: bigint,
): Promise<void> {
  const expiry = BigInt(entry.expiry);

  // Refresh on-chain settled flag first (another instance may have won).
  const s = await pub.readContract({ address: market, abi: plumeMarketAbi, functionName: "series", args: [entry.seriesId] });
  if (s[2]) {
    entry.settled = true;
    return;
  }

  const graceDeadline = expiry + GRACE_SECONDS;
  if (nowSec >= graceDeadline - ALERT_WINDOW_SECONDS) {
    alertLoud(
      `series ${entry.seriesId} on ${market} is UNSETTLED and within 2h of the expiry+24h grace deadline ` +
        `(deadline ${new Date(Number(graceDeadline) * 1000).toISOString()}). After it, settleWorthlessFallback ` +
        `can zero holders. Investigate the feed NOW.`,
    );
  }

  const hint = await findSettlementRound(pub, feed, expiry);
  if (!hint) {
    log(`series ${entry.seriesId}: no feed round >= expiry yet (feed quiet); will retry next loop`);
    return;
  }

  try {
    const { request } = await pub.simulateContract({
      address: market,
      abi: plumeMarketAbi,
      functionName: "settle",
      args: [entry.seriesId, hint.roundId],
      account,
    });
    const hash = await wallet.writeContract(request);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status === "success") {
      entry.settled = true;
      log(`SETTLED ${entry.seriesId} on ${market} @ round ${hint.roundId} (answer ${hint.answer}) tx ${hash}`);
    } else {
      log(`settle tx reverted post-simulation for ${entry.seriesId} (${hash}) — will retry`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("AlreadySettled")) {
      entry.settled = true; // raced another keeper — success, stay quiet
      return;
    }
    throw err;
  }
}

// ------------------------------------------------------------------------- main

async function loopOnce(cfg: {
  pub: PublicClient;
  wallet: WalletClient;
  account: Account;
  deployments: DeploymentsFile;
  statePath: string;
  state: KeeperState;
  logRange: bigint;
}): Promise<void> {
  const { pub, deployments, state } = cfg;
  const headBlock = await pub.getBlockNumber();
  const nowSec = (await pub.getBlock()).timestamp;

  for (const m of deployments.markets) {
    for (const market of [m.call, m.put]) {
      const key = stateKey(market);
      let mc = state.markets[key];
      if (!mc) {
        mc = { cursor: deployments.deployBlock ?? 0, series: [] };
        state.markets[key] = mc;
      }
      try {
        await withBackoff(`discover ${market}`, 3, () => discoverSeries(pub, market, mc, headBlock, cfg.logRange));
      } catch (err) {
        log(`discovery failed for ${market}: ${err instanceof Error ? err.message.split("\n")[0] : err} — next loop`);
        continue;
      }

      for (const entry of mc.series) {
        if (entry.settled) continue; // quiet: already done
        if (BigInt(entry.expiry) > nowSec) continue; // not yet expired
        try {
          await withBackoff(`settle ${entry.seriesId}`, 3, () =>
            settleSeries(pub, cfg.wallet, cfg.account, market, m.feed, entry, nowSec),
          );
        } catch (err) {
          log(`settle failed for ${entry.seriesId}: ${err instanceof Error ? err.message.split("\n")[0] : err} — next loop`);
        }
      }
    }
  }
  writeJsonAtomic(cfg.statePath, state);
}

async function main(): Promise<void> {
  const chainId = Number(process.env.CHAIN_ID ?? NaN);
  if (!Number.isInteger(chainId)) throw new Error("env CHAIN_ID required (4663 or 46630)");
  const rpcUrl = process.env.RPC_URL;
  if (!rpcUrl) throw new Error("env RPC_URL required");
  const pk = process.env.KEEPER_PRIVATE_KEY;
  if (!pk || !/^0x[0-9a-fA-F]{64}$/.test(pk)) throw new Error("env KEEPER_PRIVATE_KEY required (0x + 64 hex; throwaway key)");

  const chain = chainById(chainId);
  const pub = createPublicClient({ chain, transport: http(rpcUrl) }) as PublicClient;
  const account = privateKeyToAccount(pk as Hex0x);
  const wallet = createWalletClient({ chain, transport: http(rpcUrl), account });

  const deploymentsPath = resolve(process.env.DEPLOYMENTS_DIR ?? resolve(REPO_ROOT, "deployments"), `${chainId}.json`);
  const statePath = resolve(process.env.KEEPER_STATE_PATH ?? resolve(REPO_ROOT, "keeper", "state.json"));
  const intervalMs = Number(process.env.KEEPER_INTERVAL_MS ?? 300_000);
  const logRange = BigInt(process.env.KEEPER_LOG_RANGE ?? 50_000);

  log(`chain ${chainId}, keeper ${account.address}, deployments ${deploymentsPath}, state ${statePath}, every ${intervalMs / 1000}s`);

  for (;;) {
    try {
      if (!existsSync(deploymentsPath)) {
        log(`no deployments file at ${deploymentsPath} — nothing to keep yet (sleeping)`);
      } else {
        const deployments = readJsonFile<DeploymentsFile | null>(deploymentsPath, null);
        if (!deployments || !Array.isArray(deployments.markets)) {
          log(`deployments file malformed or empty at ${deploymentsPath} — skipping pass`);
        } else if (deployments.chainId !== chainId) {
          throw new Error(`deployments chainId ${deployments.chainId} != env CHAIN_ID ${chainId}`);
        } else if (deployments.markets.length === 0) {
          log("deployments file has no markets — nothing to keep yet");
        } else {
          const state = readJsonFile<KeeperState>(statePath, { chainId, markets: {} });
          if (state.chainId !== chainId) throw new Error(`state.json chainId ${state.chainId} != ${chainId} — delete stale state`);
          await loopOnce({ pub, wallet, account, deployments, statePath, state, logRange });
        }
      }
    } catch (err) {
      log(`pass failed: ${err instanceof Error ? err.message.split("\n")[0] : err}`);
    }
    if (process.env.KEEPER_ONCE === "1") return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

main().catch((err) => {
  console.error("[keeper] fatal:", err);
  process.exit(1);
});

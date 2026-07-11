/**
 * validate-feed.ts — feed staleness monitor (48h target run).
 *
 * Polls a Chainlink NVDA feed every POLL_INTERVAL_MS (default 10 min), appends
 * one entry per poll to validation/feed-log.json (valid JSON array, atomic
 * writes), and runs until killed.
 *
 * Usage:
 *   npx tsx script/validate-feed.ts
 *
 * Env (all optional — sensible defaults documented below):
 *   NVDA_FEED_TESTNET   testnet NVDA feed proxy address. NOT PUBLISHED in any
 *                       docs as of 2026-07-08 (Chainlink lists mainnet feeds
 *                       only); if unset, the poller falls
 *                       back to the DOCUMENTED MAINNET feed via read-only RPC
 *                       (read-only; no transactions).
 *   FEED_ADDRESS        explicit feed override (wins over NVDA_FEED_TESTNET).
 *   RPC_URL             explicit RPC override. Defaults: testnet RPC when a
 *                       testnet feed is given, else mainnet RPC.
 *   POLL_INTERVAL_MS    default 600000 (10 min).
 *   FEED_LOG_PATH       default validation/feed-log.json (repo-relative).
 *
 * Log entry: { ts, network, feed, roundId, answer, decimals, updatedAt,
 *              gapSinceLastUpdate (ts − updatedAt, s),
 *              heartbeatGap (updatedAt − previous distinct updatedAt, s | null),
 *              error? }
 */
import { createPublicClient, http, type PublicClient } from "viem";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { MAINNET, optionalAddress, robinhoodMainnet, robinhoodTestnet, type Hex0x } from "./lib/chains";
import { aggregatorV3Abi, readLatestRound } from "./lib/feed";
import { appendJsonArray, readJsonFile } from "./lib/json-store";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface FeedLogEntry {
  ts: number;
  network: string;
  feed: string;
  roundId: string | null;
  answer: string | null;
  decimals: number | null;
  updatedAt: number | null;
  gapSinceLastUpdate: number | null;
  heartbeatGap: number | null;
  error?: string;
}

function config(): { client: PublicClient; feed: Hex0x; network: string; logPath: string; intervalMs: number } {
  const explicit = optionalAddress("FEED_ADDRESS");
  const testnetFeed = optionalAddress("NVDA_FEED_TESTNET");
  let feed: Hex0x;
  let chain = robinhoodTestnet;
  if (explicit !== undefined) {
    feed = explicit;
    chain = process.env.RPC_URL?.includes("mainnet") ? robinhoodMainnet : robinhoodTestnet;
  } else if (testnetFeed !== undefined) {
    feed = testnetFeed;
  } else {
    // Documented fallback: no testnet NVDA feed exists in docs;
    // monitor the documented mainnet feed read-only instead of guessing.
    feed = MAINNET.feeds.NVDA;
    chain = robinhoodMainnet;
    console.warn(
      "[validate-feed] NVDA_FEED_TESTNET not set and no testnet feed is documented — " +
        "falling back to DOCUMENTED MAINNET NVDA feed (read-only).",
    );
  }
  const rpcUrl = process.env.RPC_URL ?? chain.rpcUrls.default.http[0];
  const client = createPublicClient({ chain, transport: http(rpcUrl) }) as PublicClient;
  return {
    client,
    feed,
    network: chain.testnet ? "testnet" : "mainnet",
    logPath: resolve(REPO_ROOT, process.env.FEED_LOG_PATH ?? "validation/feed-log.json"),
    intervalMs: Number(process.env.POLL_INTERVAL_MS ?? 600_000),
  };
}

function lastDistinctUpdatedAt(logPath: string, feed: string): number | null {
  const entries = readJsonFile<FeedLogEntry[]>(logPath, []);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e && e.feed === feed && e.updatedAt !== null) return e.updatedAt;
  }
  return null;
}

async function pollOnce(cfg: ReturnType<typeof config>, decimalsCache: { value: number | null }): Promise<void> {
  const ts = Math.floor(Date.now() / 1000);
  try {
    if (decimalsCache.value === null) {
      decimalsCache.value = await cfg.client.readContract({
        address: cfg.feed,
        abi: aggregatorV3Abi,
        functionName: "decimals",
      });
    }
    const rd = await readLatestRound(cfg.client, cfg.feed);
    const prevUpdatedAt = lastDistinctUpdatedAt(cfg.logPath, cfg.feed);
    const updatedAt = Number(rd.updatedAt);
    const entry: FeedLogEntry = {
      ts,
      network: cfg.network,
      feed: cfg.feed,
      roundId: rd.roundId.toString(),
      answer: rd.answer.toString(),
      decimals: decimalsCache.value,
      updatedAt,
      gapSinceLastUpdate: ts - updatedAt,
      heartbeatGap: prevUpdatedAt !== null && updatedAt !== prevUpdatedAt ? updatedAt - prevUpdatedAt : null,
    };
    appendJsonArray(cfg.logPath, entry);
    console.log(
      `[validate-feed] ${new Date(ts * 1000).toISOString()} round=${entry.roundId} answer=${entry.answer} ` +
        `updatedAt=${new Date(updatedAt * 1000).toISOString()} age=${entry.gapSinceLastUpdate}s` +
        (entry.heartbeatGap !== null ? ` heartbeatGap=${entry.heartbeatGap}s` : ""),
    );
  } catch (err) {
    const entry: FeedLogEntry = {
      ts,
      network: cfg.network,
      feed: cfg.feed,
      roundId: null,
      answer: null,
      decimals: decimalsCache.value,
      updatedAt: null,
      gapSinceLastUpdate: null,
      heartbeatGap: null,
      error: err instanceof Error ? err.message : String(err),
    };
    appendJsonArray(cfg.logPath, entry);
    console.error(`[validate-feed] poll error: ${entry.error}`);
  }
}

async function main(): Promise<void> {
  const cfg = config();
  console.log(`[validate-feed] polling ${cfg.network} feed ${cfg.feed} every ${cfg.intervalMs / 1000}s -> ${cfg.logPath}`);
  const decimalsCache = { value: null as number | null };
  // Immediate first poll, then fixed interval, forever (until killed).
  for (;;) {
    await pollOnce(cfg, decimalsCache);
    await new Promise((r) => setTimeout(r, cfg.intervalMs));
  }
}

main().catch((err) => {
  console.error("[validate-feed] fatal:", err);
  process.exit(1);
});

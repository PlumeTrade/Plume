/**
 * feed-history.ts — feed-history fetcher (serves the quote engine's
 * realized-vol input and post-hoc settlement audits).
 *
 * Walks getRoundData BACKWARDS from the latest round, page by page, caching to
 * validation/feed-history/{symbol}.json. RESUMABLE: reruns only fetch rounds
 * older than the oldest cached one plus anything newer than the newest cached
 * one — interrupt at will. Handles proxy phase boundaries (descends to earlier
 * phases when a phase's history is exhausted) and pruned history (stops when
 * getRoundData stops answering).
 *
 * Usage:
 *   npx tsx script/feed-history.ts --symbol NVDA [--max-rounds 5000]
 *     [--feed 0x...] [--rpc URL] [--min-timestamp unix]
 *
 * Defaults: documented mainnet feed for --symbol (script/lib/chains.ts
 * provenance), mainnet RPC, 2000 rounds/run, stop at 90 days of history.
 * Reads only — no transactions.
 *
 * Cache schema (validation/feed-history/{symbol}.json):
 *   { symbol, feed, decimals, updatedAtUtc,
 *     rounds: [{ roundId: string, answer: string, updatedAt: number }] }
 *   rounds sorted ascending by updatedAt; roundId is the PROXY round id.
 */
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createPublicClient, http, type PublicClient } from "viem";
import { MAINNET, robinhoodMainnet, optionalAddress, type Hex0x } from "./lib/chains";
import { aggregatorV3Abi, phaseOf, aggregatorRoundOf, proxyRoundId, readLatestRound, tryGetRound } from "./lib/feed";
import { readJsonFile, writeJsonAtomic } from "./lib/json-store";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface CachedRound {
  roundId: string;
  answer: string;
  updatedAt: number;
}

interface HistoryCache {
  symbol: string;
  feed: Hex0x;
  decimals: number;
  updatedAtUtc: string;
  rounds: CachedRound[];
}

function parseArgs(argv: string[]): { symbol: string; feed?: Hex0x; rpc?: string; maxRounds: number; minTimestamp: number } {
  const out = { symbol: "NVDA", maxRounds: 2000, minTimestamp: Math.floor(Date.now() / 1000) - 90 * 86400 } as ReturnType<typeof parseArgs>;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${a}`);
      return v;
    };
    if (a === "--symbol") out.symbol = next();
    else if (a === "--feed") out.feed = next() as Hex0x;
    else if (a === "--rpc") out.rpc = next();
    else if (a === "--max-rounds") out.maxRounds = Number(next());
    else if (a === "--min-timestamp") out.minTimestamp = Number(next());
    else if (a !== undefined) throw new Error(`unknown flag ${a}`);
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const feeds = MAINNET.feeds as Record<string, string>;
  const feed = args.feed ?? optionalAddress(`FEED_${args.symbol}`) ?? (feeds[args.symbol] as Hex0x | undefined);
  if (!feed) throw new Error(`no documented feed for symbol ${args.symbol} — pass --feed (never guess addresses)`);
  const rpc = args.rpc ?? robinhoodMainnet.rpcUrls.default.http[0]!;
  const client = createPublicClient({ chain: robinhoodMainnet, transport: http(rpc) }) as PublicClient;

  const path = resolve(REPO_ROOT, "validation", "feed-history", `${args.symbol}.json`);
  const decimals = await client.readContract({ address: feed as Hex0x, abi: aggregatorV3Abi, functionName: "decimals" });
  const cache = readJsonFile<HistoryCache>(path, {
    symbol: args.symbol,
    feed: feed as Hex0x,
    decimals,
    updatedAtUtc: "",
    rounds: [],
  });
  if (cache.feed.toLowerCase() !== feed.toLowerCase()) {
    throw new Error(`cache ${path} is for feed ${cache.feed}, requested ${feed} — delete it or use another symbol`);
  }
  const known = new Set(cache.rounds.map((r) => r.roundId));
  const latest = await readLatestRound(client, feed as Hex0x);
  console.log(`[feed-history] ${args.symbol} ${feed}: cached ${cache.rounds.length} rounds; latest on-chain round ${latest.roundId}`);

  let fetched = 0;
  const add = (roundId: bigint, answer: bigint, updatedAt: bigint): void => {
    const id = roundId.toString();
    if (known.has(id)) return;
    known.add(id);
    cache.rounds.push({ roundId: id, answer: answer.toString(), updatedAt: Number(updatedAt) });
    fetched++;
  };

  // resume points: walk backwards from (oldest cached round − 1) if a cache
  // exists, and also forward-fill anything newer than the newest cached round.
  const oldest = cache.rounds.length > 0 ? BigInt(cache.rounds.reduce((m, r) => (BigInt(r.roundId) < BigInt(m.roundId) ? r : m)).roundId) : undefined;
  const newest = cache.rounds.length > 0 ? BigInt(cache.rounds.reduce((m, r) => (BigInt(r.roundId) > BigInt(m.roundId) ? r : m)).roundId) : undefined;

  let cursor = latest.roundId;
  add(latest.roundId, latest.answer, latest.updatedAt);

  while (fetched < args.maxRounds) {
    // choose the next round id to fetch, descending; skip the contiguous cached span
    if (newest !== undefined && oldest !== undefined && cursor <= newest && cursor >= oldest) {
      cursor = oldest; // jump over the cached span
    }
    const phase = phaseOf(cursor);
    const aggRound = aggregatorRoundOf(cursor);
    if (aggRound <= 1n) {
      if (phase <= 1n) {
        console.log("[feed-history] reached round 1 of phase 1 — full history cached");
        break;
      }
      // phase boundary: find the tail of the previous phase by galloping down
      let prevTail: bigint | undefined;
      for (let probe = 1n << 20n; probe >= 1n; probe /= 2n) {
        const rd = await tryGetRound(client, feed as Hex0x, proxyRoundId(phase - 1n, probe));
        if (rd) {
          prevTail = probe;
          break;
        }
      }
      if (prevTail === undefined) {
        console.log(`[feed-history] phase ${phase - 1n} unreadable (pruned) — stopping`);
        break;
      }
      cursor = proxyRoundId(phase - 1n, prevTail);
      continue;
    }
    cursor = proxyRoundId(phase, aggRound - 1n);
    const rd = await tryGetRound(client, feed as Hex0x, cursor);
    if (!rd) {
      console.log(`[feed-history] round ${cursor} unreadable (pruned history) — stopping`);
      break;
    }
    if (Number(rd.updatedAt) < args.minTimestamp) {
      console.log(`[feed-history] reached --min-timestamp (${args.minTimestamp}) — stopping`);
      break;
    }
    add(rd.roundId, rd.answer, rd.updatedAt);
    if (fetched % 100 === 0 && fetched > 0) {
      cache.rounds.sort((a, b) => a.updatedAt - b.updatedAt);
      cache.updatedAtUtc = new Date().toISOString();
      writeJsonAtomic(path, cache); // checkpoint — resumable at any kill point
      console.log(`[feed-history] ${fetched} fetched (checkpointed; oldest so far ${new Date(cache.rounds[0]!.updatedAt * 1000).toISOString()})`);
    }
  }

  cache.rounds.sort((a, b) => a.updatedAt - b.updatedAt);
  cache.updatedAtUtc = new Date().toISOString();
  writeJsonAtomic(path, cache);
  console.log(
    `[feed-history] done: +${fetched} new rounds, total ${cache.rounds.length}, ` +
      `span ${cache.rounds.length ? `${new Date(cache.rounds[0]!.updatedAt * 1000).toISOString()} .. ${new Date(cache.rounds[cache.rounds.length - 1]!.updatedAt * 1000).toISOString()}` : "empty"} -> ${path}`,
  );
}

main().catch((err) => {
  console.error("feed-history fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});

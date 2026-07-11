/**
 * Chainlink feed helpers shared by the poller, e2e cycle, keeper and history
 * fetcher: AggregatorV3 ABI, typed reads, and the off-chain settlement-round
 * hint search required by the settlement price rule (earliest round with
 * updatedAt >= expiry; contract only verifies the hint, never loops).
 */
import type { PublicClient } from "viem";
import type { Hex0x } from "./chains";

export const aggregatorV3Abi = [
  {
    type: "function",
    name: "latestRoundData",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "startedAt", type: "uint256" },
      { name: "updatedAt", type: "uint256" },
      { name: "answeredInRound", type: "uint80" },
    ],
  },
  {
    type: "function",
    name: "getRoundData",
    stateMutability: "view",
    inputs: [{ name: "roundId", type: "uint80" }],
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "startedAt", type: "uint256" },
      { name: "updatedAt", type: "uint256" },
      { name: "answeredInRound", type: "uint80" },
    ],
  },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "description", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "version", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  // Chainlink proxy-only surface (EACAggregatorProxy)
  { type: "function", name: "phaseId", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "aggregator", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  {
    type: "function",
    name: "phaseAggregators",
    stateMutability: "view",
    inputs: [{ type: "uint16" }],
    outputs: [{ type: "address" }],
  },
  // OffchainAggregator clamps
  { type: "function", name: "minAnswer", stateMutability: "view", inputs: [], outputs: [{ type: "int192" }] },
  { type: "function", name: "maxAnswer", stateMutability: "view", inputs: [], outputs: [{ type: "int192" }] },
] as const;

export interface RoundData {
  roundId: bigint;
  answer: bigint;
  startedAt: bigint;
  updatedAt: bigint;
  answeredInRound: bigint;
}

export const PHASE_OFFSET = 64n; // proxy roundId = (phaseId << 64) | aggregatorRoundId

export function phaseOf(roundId: bigint): bigint {
  return roundId >> PHASE_OFFSET;
}
export function aggregatorRoundOf(roundId: bigint): bigint {
  return roundId & ((1n << PHASE_OFFSET) - 1n);
}
export function proxyRoundId(phase: bigint, aggRound: bigint): bigint {
  return (phase << PHASE_OFFSET) | aggRound;
}

export async function readLatestRound(client: PublicClient, feed: Hex0x): Promise<RoundData> {
  const [roundId, answer, startedAt, updatedAt, answeredInRound] = await client.readContract({
    address: feed,
    abi: aggregatorV3Abi,
    functionName: "latestRoundData",
  });
  return { roundId, answer, startedAt, updatedAt, answeredInRound };
}

/** getRoundData that returns undefined instead of throwing for missing rounds. */
export async function tryGetRound(
  client: PublicClient,
  feed: Hex0x,
  roundId: bigint,
): Promise<RoundData | undefined> {
  try {
    const [id, answer, startedAt, updatedAt, answeredInRound] = await client.readContract({
      address: feed,
      abi: aggregatorV3Abi,
      functionName: "getRoundData",
      args: [roundId],
    });
    if (updatedAt === 0n) return undefined; // incomplete/nonexistent round
    return { roundId: id, answer, startedAt, updatedAt, answeredInRound };
  } catch {
    return undefined;
  }
}

/**
 * Off-chain settlement round hint: the EARLIEST round with
 * updatedAt >= expiry, where the previous round has updatedAt < expiry.
 *
 * Strategy: within the latest phase, binary-search aggregator round numbers
 * (they are dense within a phase). If even the earliest queryable round of the
 * latest phase is >= expiry, walk phases downward (proxy phase boundary case):
 * if the previous phase's last round is < expiry, the first round of the
 * current phase IS the answer (documented edge accepted by the contract).
 *
 * Returns undefined if no round with updatedAt >= expiry exists yet.
 */
export async function findSettlementRound(
  client: PublicClient,
  feed: Hex0x,
  expiry: bigint,
): Promise<RoundData | undefined> {
  const latest = await readLatestRound(client, feed);
  if (latest.updatedAt < expiry) return undefined; // feed hasn't printed past expiry yet

  let phase = phaseOf(latest.roundId);
  let hiRound = aggregatorRoundOf(latest.roundId);

  // Descend phases while the entire current phase is >= expiry.
  while (phase > 1n) {
    const first = await earliestQueryableRound(client, feed, phase, phase === phaseOf(latest.roundId) ? hiRound : undefined);
    if (first === undefined) break; // phase unreadable; settle within what we can read
    if (first.updatedAt < expiry) break; // boundary round is inside this phase
    // Whole phase >= expiry: check previous phase's tail.
    const prevTail = await latestRoundOfPhase(client, feed, phase - 1n);
    if (prevTail === undefined || prevTail.updatedAt >= expiry) {
      // Previous phase unreadable or also >= expiry: keep descending if possible,
      // otherwise accept the first round of this phase (phase-boundary edge).
      if (prevTail === undefined) return first;
      phase = phase - 1n;
      hiRound = aggregatorRoundOf(prevTail.roundId);
      continue;
    }
    return first; // prev phase ended before expiry -> first round of this phase is earliest >= expiry
  }

  // Binary search within `phase` over [lo, hi] for earliest updatedAt >= expiry.
  const hi = phase === phaseOf(latest.roundId) ? hiRound : aggregatorRoundOf((await latestRoundOfPhase(client, feed, phase))!.roundId);
  let lo = 1n;
  let best: RoundData | undefined;
  let hiCur = hi;
  while (lo <= hiCur) {
    const mid = (lo + hiCur) / 2n;
    const rd = await tryGetRound(client, feed, proxyRoundId(phase, mid));
    if (rd === undefined) {
      // pruned/missing round: move lo up past it (aggregators prune old history)
      lo = mid + 1n;
      continue;
    }
    if (rd.updatedAt >= expiry) {
      best = rd;
      hiCur = mid - 1n;
    } else {
      lo = mid + 1n;
    }
  }
  return best;
}

/** Earliest round of a phase that still answers getRoundData (history may be pruned). */
async function earliestQueryableRound(
  client: PublicClient,
  feed: Hex0x,
  phase: bigint,
  knownHi?: bigint,
): Promise<RoundData | undefined> {
  const tail = knownHi !== undefined ? undefined : await latestRoundOfPhase(client, feed, phase);
  const hi = knownHi ?? (tail ? aggregatorRoundOf(tail.roundId) : undefined);
  if (hi === undefined) return undefined;
  // Binary search boundary between missing (low) and present (high) rounds.
  let lo = 1n;
  let hiCur = hi;
  let best: RoundData | undefined;
  while (lo <= hiCur) {
    const mid = (lo + hiCur) / 2n;
    const rd = await tryGetRound(client, feed, proxyRoundId(phase, mid));
    if (rd !== undefined) {
      best = rd;
      hiCur = mid - 1n;
    } else {
      lo = mid + 1n;
    }
  }
  return best;
}

/** Highest complete round of a phase, by galloping up from 1 then binary search. */
async function latestRoundOfPhase(client: PublicClient, feed: Hex0x, phase: bigint): Promise<RoundData | undefined> {
  if (await tryGetRound(client, feed, proxyRoundId(phase, 1n)) === undefined) {
    // even round 1 missing — try a few probes before giving up
    let probe = 2n;
    let found: RoundData | undefined;
    for (let i = 0; i < 20 && found === undefined; i++) {
      found = await tryGetRound(client, feed, proxyRoundId(phase, probe));
      probe *= 2n;
    }
    if (found === undefined) return undefined;
  }
  let lo = 1n;
  let hi = 2n;
  while (await tryGetRound(client, feed, proxyRoundId(phase, hi)) !== undefined) {
    lo = hi;
    hi *= 2n;
    if (hi > 1n << 40n) break; // safety bound
  }
  let best: RoundData | undefined;
  let hiCur = hi;
  while (lo <= hiCur) {
    const mid = (lo + hiCur) / 2n;
    const rd = await tryGetRound(client, feed, proxyRoundId(phase, mid));
    if (rd !== undefined) {
      best = rd;
      lo = mid + 1n;
    } else {
      hiCur = mid - 1n;
    }
  }
  return best;
}

/**
 * e2e-cycle.ts — B3 full option lifecycle against Plume markets, every balance
 * delta asserted EXACTLY (underlying, quote, series token, writerState views)
 * against the bigint contract-math mirror in script/lib/market-math.ts.
 *
 * Lifecycle: approve + writeAndList -> buy (×2) -> series-token transfer to a
 * third wallet -> partial exercise by wallet3 (fresh-price path) -> buyToClose
 * by the writer (bounded by unassigned; over-close probe must revert) ->
 * cancelOffer remainder -> warp/wait to expiry -> computeSettlementHint (binary
 * search over getRoundData via script/lib/feed.ts) -> settle -> redeem -> reclaim.
 *
 * FEE-AWARE: premiumFeeBps()/settlementFeeBps()/feeTreasury()
 * are read from the market at the start and EVERY premium/payout assertion
 * computes the exact split — buyer pays the full listed premium, writer
 * receives premium − floor(premium·p/10000), holder payouts are
 * payout − floor(payout·s/10000), and the TREASURY's delta is asserted for
 * every fee-bearing action. The writer's buyToClose/cancel/reclaim deltas are
 * asserted against pre-fee math — passing them proves fee-neutrality of the
 * writer's collateral path. In FORK MODE a fee-rate-change leg additionally
 * impersonates the feeSetter via anvil on the mock-feed markets: setFees to
 * 200/500 bps, assert the VERY NEXT buy and exercise use the new rates, then
 * set back and assert the restored rates on redeem.
 *
 * Modes
 * -----
 * FORK MODE (--anvil-fork [forkUrl]): spawns `anvil --fork-url` (default fork
 * source: Robinhood mainnet RPC — READ-ONLY fork; no live transactions), then:
 *   1. deploys PlumeFactory bound to the REAL USDG, plus a call/put market
 *      pair bound to the REAL NVDA token and REAL Chainlink NVDA/USD feed,
 *      and drives the PRE-EXPIRY legs against the real feed (the fork cannot
 *      mint post-expiry feed rounds, so expiry settlement is not reachable
 *      against the real feed on a static fork — documented limitation). The
 *      real-feed exercise leg runs only when the feed is fresh (<=25 min);
 *      otherwise it is SKIPPED loudly (StalePrice is the contract's designed
 *      behavior for that window) and proven on the mock-feed market instead.
 *   2. deploys a MockFeed(8) (test/Mocks.sol, forge-built artifact) plus a
 *      second call/put market pair on the REAL tokens, and drives the FULL
 *      lifecycle (incl. warp, round-hint settlement, redeem, reclaim) there.
 * Wallets are anvil's built-in dev accounts (publicly known test keys — never
 * fund them anywhere real), gas via anvil_setBalance, token balances via
 * deal-style anvil_setStorageAt with a slot finder (see script/lib/anvil.ts;
 * whale impersonation via stealFrom() is the documented fallback).
 *
 * LIVE MODE (no --anvil-fork): drives one market pair given by
 * --market-call/--market-put on --rpc, wallets from env PRIVATE_KEY_WRITER /
 * PRIVATE_KEY_BUYER / PRIVATE_KEY_HOLDER (throwaway keys, pre-funded), waits
 * wall-clock for expiry and for the first feed round >= expiry. Intended for
 * the testnet mock-market environment and the gated mainnet proof cycle.
 *
 * Flags: --rpc <url> --market-call <addr> --market-put <addr>
 *        --expiry-offset <seconds> --anvil-fork [forkUrl] --port <anvil port>
 * Exit: nonzero on ANY assertion failure.
 */
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  createWalletClient,
  http,
  parseEventLogs,
  type Account,
  type Chain,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { MAINNET, robinhoodMainnet, chainById, type Hex0x } from "./lib/chains";
import { aggregatorV3Abi, findSettlementRound, readLatestRound } from "./lib/feed";
import { plumeMarketAbi, plumeFactoryAbi, erc20Abi, mockFeedAbi } from "./lib/plume-abi";
import { SeriesModel, type MarketKind } from "./lib/market-math";
import { deal, findBalanceSlot, loadArtifact, makeClients, spawnAnvilFork, type Clients } from "./lib/anvil";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OPT = 10n ** 18n;

/** anvil's built-in dev accounts #0-#2 — TEST KEYS, publicly known. */
const ANVIL_KEYS: Hex0x[] = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
];

// ------------------------------------------------------------------ CLI / util

interface Cli {
  rpc?: string;
  marketCall?: Hex0x;
  marketPut?: Hex0x;
  expiryOffset: number;
  anvilFork?: string; // fork source url ("" -> default mainnet)
  port: number;
}

function parseCli(argv: string[]): Cli {
  const cli: Cli = { expiryOffset: 300, port: 8547 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${a}`);
      return v;
    };
    if (a === "--rpc") cli.rpc = next();
    else if (a === "--market-call") cli.marketCall = next() as Hex0x;
    else if (a === "--market-put") cli.marketPut = next() as Hex0x;
    else if (a === "--expiry-offset") cli.expiryOffset = Number(next());
    else if (a === "--port") cli.port = Number(next());
    else if (a === "--anvil-fork") {
      const peek = argv[i + 1];
      cli.anvilFork = peek !== undefined && !peek.startsWith("--") ? argv[++i]! : "";
    } else if (a !== undefined) throw new Error(`unknown flag ${a}`);
  }
  return cli;
}

let failures = 0;
function check(label: string, actual: bigint | boolean | string, expected: bigint | boolean | string): void {
  const ok = actual === expected;
  if (!ok) failures++;
  console.log(`${ok ? "  ok " : "  FAIL"} ${label}: ${actual}${ok ? "" : ` (expected ${expected})`}`);
}

function note(msg: string): void {
  console.log(`\n=== ${msg}`);
}

// ------------------------------------------------------------------- lifecycle

interface Wallets {
  writer: { account: Account; wallet: WalletClient };
  buyer: { account: Account; wallet: WalletClient };
  holder: { account: Account; wallet: WalletClient };
}

interface Ctx {
  pub: PublicClient;
  chain: Chain;
  wallets: Wallets;
  /** present only in fork mode */
  cheats?: Clients;
}

async function write(
  ctx: Ctx,
  who: { account: Account; wallet: WalletClient },
  address: Hex0x,
  abi: typeof plumeMarketAbi | typeof plumeFactoryAbi | typeof erc20Abi | typeof mockFeedAbi,
  functionName: string,
  args: readonly unknown[],
) {
  const { request, result } = await ctx.pub.simulateContract({
    address,
    abi: abi as never,
    functionName: functionName as never,
    args: args as never,
    account: who.account,
    chain: ctx.chain,
  });
  const hash = await who.wallet.writeContract(request as never);
  const receipt = await ctx.pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${functionName} reverted post-simulation (${hash})`);
  return { result: result as unknown, receipt };
}

async function expectRevert(
  ctx: Ctx,
  who: { account: Account; wallet: WalletClient },
  address: Hex0x,
  functionName: string,
  args: readonly unknown[],
  errorNeedle: string,
  label: string,
): Promise<void> {
  try {
    await ctx.pub.simulateContract({
      address,
      abi: plumeMarketAbi,
      functionName: functionName as never,
      args: args as never,
      account: who.account,
      chain: ctx.chain,
    });
    failures++;
    console.log(`  FAIL ${label}: did not revert`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const ok = msg.includes(errorNeedle);
    if (!ok) failures++;
    console.log(`  ${ok ? "ok " : "FAIL"} ${label}: reverted${ok ? ` with ${errorNeedle}` : `, but not with ${errorNeedle}: ${msg.slice(0, 200)}`}`);
  }
}

interface TokenRefs {
  underlying: Hex0x;
  quote: Hex0x;
  feed: Hex0x;
}

async function balances(ctx: Ctx, token: Hex0x, holders: Hex0x[]): Promise<bigint[]> {
  return Promise.all(
    holders.map((h) => ctx.pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [h] })),
  );
}

async function assertWriterState(ctx: Ctx, market: Hex0x, sid: Hex0x, writer: Hex0x, model: SeriesModel, tag: string) {
  const [unassigned, assigned, released] = await ctx.pub.readContract({
    address: market,
    abi: plumeMarketAbi,
    functionName: "writerState",
    args: [sid, writer],
  });
  const m = model.writerState(writer);
  check(`${tag} writerState.unassignedOutstanding`, unassigned, m.unassignedOutstanding);
  check(`${tag} writerState.assignedSoFar`, assigned, m.assignedSoFar);
  check(`${tag} writerState.releasedCollateral`, released, m.releasedCollateral);
}

interface LifecycleOpts {
  kind: MarketKind;
  market: Hex0x;
  tokens: TokenRefs;
  strike: bigint;
  expiry: bigint;
  premiumPerOption: bigint;
  /** control over time & feed: fork+mock can warp and print rounds */
  warp?: (seconds: bigint) => Promise<void>;
  pushRound?: (answer: bigint) => Promise<void>;
  /** prices (feed decimals) for the exercise leg and the settlement round (mock control only) */
  exercisePrice?: bigint;
  settlePrice?: bigint;
  /** run only the pre-expiry legs (real feed on a static fork can never settle) */
  preExpiryOnly?: boolean;
  /** attempt the exercise leg on the real feed only if fresh */
  skipExerciseIfStale?: boolean;
  /** FORK MODE ONLY: fee-rate-change leg — setFees as the impersonated
   *  feeSetter; changed rates are asserted on the very next buy + exercise,
   *  then set back (redeem asserts the restored rates). */
  feeLeg?: {
    setFees: (premiumBps: number, settlementBps: number) => Promise<void>;
    changedPremiumBps: number;
    changedSettlementBps: number;
  };
}

async function runLifecycle(ctx: Ctx, o: LifecycleOpts): Promise<void> {
  const { writer, buyer, holder } = ctx.wallets;
  const W = writer.account.address as Hex0x;
  const B = buyer.account.address as Hex0x;
  const H = holder.account.address as Hex0x;
  const collateralToken = o.kind === "call" ? o.tokens.underlying : o.tokens.quote;

  const [feedDec, underDec, quoteDec] = await Promise.all([
    ctx.pub.readContract({ address: o.tokens.feed, abi: aggregatorV3Abi, functionName: "decimals" }),
    ctx.pub.readContract({ address: o.tokens.underlying, abi: erc20Abi, functionName: "decimals" }),
    ctx.pub.readContract({ address: o.tokens.quote, abi: erc20Abi, functionName: "decimals" }),
  ]);
  const model = new SeriesModel({
    kind: o.kind,
    strike: o.strike,
    feedDecimals: feedDec,
    underlyingDecimals: underDec,
    quoteDecimals: quoteDec,
  });

  // Fee params: read the CURRENT stored bps + treasury at cycle start;
  // every premium/payout assertion below is computed fee-aware from these
  // (and re-read after every setFees leg — rates apply to the NEXT action).
  const [pBps0, sBps0, treasury] = await Promise.all([
    ctx.pub.readContract({ address: o.market, abi: plumeMarketAbi, functionName: "premiumFeeBps" }),
    ctx.pub.readContract({ address: o.market, abi: plumeMarketAbi, functionName: "settlementFeeBps" }),
    ctx.pub.readContract({ address: o.market, abi: plumeMarketAbi, functionName: "feeTreasury" }) as Promise<Hex0x>,
  ]);
  model.setFees(BigInt(pBps0), BigInt(sBps0));
  console.log(`  fees: premium ${pBps0} bps / settlement ${sBps0} bps -> treasury ${treasury}`);

  const WRITE_AMT = 5n * OPT;
  const BUY1_AMT = 3n * OPT;
  const BUY2_AMT = 1n * OPT; // second buy: fee-rate-change probe in fork mode
  const BOUGHT_TOTAL = BUY1_AMT + BUY2_AMT;
  const XFER_HOLDER = 2n * OPT;
  const EXERCISE_AMT = 1n * OPT;
  const XFER_BACK = 1n * OPT;
  const BTC_AMT = 1n * OPT;
  const CANCEL_AMT = WRITE_AMT - BOUGHT_TOTAL;

  const sid = await ctx.pub.readContract({
    address: o.market,
    abi: plumeMarketAbi,
    functionName: "seriesIdFor",
    args: [o.strike, Number(o.expiry) as never],
  });

  note(`${o.kind.toUpperCase()} market ${o.market} — strike ${o.strike} expiry ${o.expiry} series ${sid}`);
  const lockedStart = await ctx.pub.readContract({ address: o.market, abi: plumeMarketAbi, functionName: "totalLocked" });

  // --- approve + writeAndList ------------------------------------------------
  const lock = model.lockForWrite(WRITE_AMT);
  await write(ctx, writer, collateralToken, erc20Abi, "approve", [o.market, lock]);
  let [wColl0] = await balances(ctx, collateralToken, [W]);
  const wRes = await write(ctx, writer, o.market, plumeMarketAbi, "writeAndList", [
    o.strike,
    Number(o.expiry),
    WRITE_AMT,
    o.premiumPerOption,
  ]);
  const written = parseEventLogs({ abi: plumeMarketAbi, logs: wRes.receipt.logs, eventName: "Written" });
  const offerId = written[0]!.args.offerId;
  let [wColl1] = await balances(ctx, collateralToken, [W]);
  check("writeAndList: writer collateral delta", wColl0! - wColl1!, lock);
  check(
    "writeAndList: totalLocked",
    await ctx.pub.readContract({ address: o.market, abi: plumeMarketAbi, functionName: "totalLocked" }),
    lockedStart + lock,
  );

  // --- buy (fee-aware split: buyer pays full total; writer gets premium−fee;
  //     treasury delta asserted) -----------------------------------------------
  const doBuy = async (amount: bigint, tag: string): Promise<void> => {
    const premium = model.buy(W, amount, o.premiumPerOption);
    const fee = model.premiumFee(premium);
    await write(ctx, buyer, o.tokens.quote, erc20Abi, "approve", [o.market, premium]);
    const [bQuote0, wQuote0, tQuote0] = await balances(ctx, o.tokens.quote, [B, W, treasury]);
    await write(ctx, buyer, o.market, plumeMarketAbi, "buy", [offerId, amount]);
    const [bQuote1, wQuote1, tQuote1] = await balances(ctx, o.tokens.quote, [B, W, treasury]);
    // put markets: the writer's quote balance also backs collateral, but premium flows buyer->writer directly
    check(`${tag}: buyer paid the full listed premium`, bQuote0! - bQuote1!, premium);
    check(`${tag}: writer received premium minus ${model.premiumFeeBps}bps fee`, wQuote1! - wQuote0!, premium - fee);
    check(`${tag}: treasury premium-fee delta`, tQuote1! - tQuote0!, fee);
  };

  await doBuy(BUY1_AMT, "buy");

  // --- fee-rate-change leg (fork mode only): the very next buy and exercise
  //     must use the changed rates -----------------------------------------------
  if (o.feeLeg) {
    await o.feeLeg.setFees(o.feeLeg.changedPremiumBps, o.feeLeg.changedSettlementBps);
    const [pNow, sNow] = await Promise.all([
      ctx.pub.readContract({ address: o.market, abi: plumeMarketAbi, functionName: "premiumFeeBps" }),
      ctx.pub.readContract({ address: o.market, abi: plumeMarketAbi, functionName: "settlementFeeBps" }),
    ]);
    check("feeLeg: premiumFeeBps changed", BigInt(pNow), BigInt(o.feeLeg.changedPremiumBps));
    check("feeLeg: settlementFeeBps changed", BigInt(sNow), BigInt(o.feeLeg.changedSettlementBps));
    model.setFees(BigInt(o.feeLeg.changedPremiumBps), BigInt(o.feeLeg.changedSettlementBps));
  }
  await doBuy(BUY2_AMT, o.feeLeg ? `buy2 @ changed ${o.feeLeg.changedPremiumBps}bps` : "buy2");

  const seriesTokenAddr = (await ctx.pub.readContract({
    address: o.market,
    abi: plumeMarketAbi,
    functionName: "seriesToken",
    args: [sid],
  })) as Hex0x;
  check("buy: series token deployed", seriesTokenAddr !== "0x0000000000000000000000000000000000000000", true);
  const sym = await ctx.pub.readContract({ address: seriesTokenAddr, abi: erc20Abi, functionName: "symbol" });
  console.log(`  series token ${seriesTokenAddr} (${sym})`);
  check("buy: buyer series balance", (await balances(ctx, seriesTokenAddr, [B]))[0]!, BOUGHT_TOTAL);
  check(
    "buy: series totalSupply == model outstanding",
    await ctx.pub.readContract({ address: seriesTokenAddr, abi: erc20Abi, functionName: "totalSupply" }),
    model.totalOutstanding,
  );
  await assertWriterState(ctx, o.market, sid, W, model, "post-buy");

  // --- secondary transfer to wallet3 ------------------------------------------
  await write(ctx, buyer, seriesTokenAddr, erc20Abi, "transfer", [H, XFER_HOLDER]);
  check("transfer: holder series balance", (await balances(ctx, seriesTokenAddr, [H]))[0]!, XFER_HOLDER);

  // --- partial exercise by wallet3 (fresh-price path) --------------------------
  let doExercise = true;
  if (o.skipExerciseIfStale) {
    const latest = await readLatestRound(ctx.pub, o.tokens.feed);
    const nowTs = (await ctx.pub.getBlock()).timestamp;
    if (nowTs - latest.updatedAt > 25n * 60n) {
      doExercise = false;
      console.log(
        `  SKIP exercise leg: real feed is ${nowTs - latest.updatedAt}s stale (>25min); ` +
          `StalePrice is the designed contract behavior — exercise leg is proven on the mock-feed market.`,
      );
      await expectRevert(ctx, holder, o.market, "exercise", [sid, EXERCISE_AMT], "StalePrice", "exercise on stale feed reverts");
    }
  }
  if (doExercise) {
    if (o.pushRound && o.exercisePrice !== undefined) await o.pushRound(o.exercisePrice);
    const S = (await readLatestRound(ctx.pub, o.tokens.feed)).answer;
    const payout = model.exercise(EXERCISE_AMT, S); // FULL formula amount (pre-fee) — index/writer math tracks this
    const fee = model.settlementFee(payout);
    const [hColl0, tColl0] = await balances(ctx, collateralToken, [H, treasury]);
    await write(ctx, holder, o.market, plumeMarketAbi, "exercise", [sid, EXERCISE_AMT]);
    const [hColl1, tColl1] = await balances(ctx, collateralToken, [H, treasury]);
    check(`exercise: holder payout minus ${model.settlementFeeBps}bps settlement fee`, hColl1! - hColl0!, payout - fee);
    check("exercise: treasury settlement-fee delta", tColl1! - tColl0!, fee);
    check("exercise: holder series balance", (await balances(ctx, seriesTokenAddr, [H]))[0]!, XFER_HOLDER - EXERCISE_AMT);
    check(
      "exercise: series totalSupply == model outstanding",
      await ctx.pub.readContract({ address: seriesTokenAddr, abi: erc20Abi, functionName: "totalSupply" }),
      model.totalOutstanding,
    );
    await assertWriterState(ctx, o.market, sid, W, model, "post-exercise");
  }

  // --- fee-rate-change leg: set BACK to the launch rates; the next
  //     payout-bearing action (redeem) must use the restored rates -------------
  if (o.feeLeg) {
    await o.feeLeg.setFees(Number(pBps0), Number(sBps0));
    const [pBack, sBack] = await Promise.all([
      ctx.pub.readContract({ address: o.market, abi: plumeMarketAbi, functionName: "premiumFeeBps" }),
      ctx.pub.readContract({ address: o.market, abi: plumeMarketAbi, functionName: "settlementFeeBps" }),
    ]);
    check("feeLeg: premiumFeeBps restored", BigInt(pBack), BigInt(pBps0));
    check("feeLeg: settlementFeeBps restored", BigInt(sBack), BigInt(sBps0));
    model.setFees(BigInt(pBps0), BigInt(sBps0));
  }

  // --- buyToClose by writer, bounded by UNASSIGNED outstanding -----------------
  await write(ctx, buyer, seriesTokenAddr, erc20Abi, "transfer", [W, XFER_BACK]); // secondary-acquired tokens
  {
    const unassigned = model.writerState(W).unassignedOutstanding;
    await expectRevert(
      ctx, writer, o.market, "buyToClose", [sid, unassigned + 1n],
      "ExceedsUnassigned", "buyToClose beyond unassigned reverts",
    );
    const release = model.buyToClose(W, BTC_AMT);
    const [wColl2] = await balances(ctx, collateralToken, [W]);
    await write(ctx, writer, o.market, plumeMarketAbi, "buyToClose", [sid, BTC_AMT]);
    const [wColl3] = await balances(ctx, collateralToken, [W]);
    check("buyToClose: collateral released to writer", wColl3! - wColl2!, release);
    check("buyToClose: writer series balance burned", (await balances(ctx, seriesTokenAddr, [W]))[0]!, XFER_BACK - BTC_AMT);
    await assertWriterState(ctx, o.market, sid, W, model, "post-buyToClose");
  }

  // --- cancel the unsold remainder ---------------------------------------------
  if (CANCEL_AMT > 0n) {
    const release = model.releaseForCancel(CANCEL_AMT);
    const [wColl4] = await balances(ctx, collateralToken, [W]);
    await write(ctx, writer, o.market, plumeMarketAbi, "cancelOffer", [offerId, CANCEL_AMT]);
    const [wColl5] = await balances(ctx, collateralToken, [W]);
    check("cancelOffer: collateral released", wColl5! - wColl4!, release);
  }

  if (o.preExpiryOnly) {
    console.log(
      "  NOTE: pre-expiry legs complete. Expiry settlement is not reachable against the REAL feed on a static fork " +
        "(the forked aggregator can never print a round with updatedAt >= a post-fork expiry); " +
        "the full settlement path is proven on the mock-feed market in this same run.",
    );
    return;
  }

  // --- warp/wait to expiry -------------------------------------------------------
  if (o.warp) {
    const nowTs = (await ctx.pub.getBlock()).timestamp;
    await o.warp(o.expiry - nowTs + 61n);
  } else {
    const waitMs = Number(o.expiry) * 1000 - Date.now() + 5_000;
    if (waitMs > 0) {
      console.log(`  waiting ${(waitMs / 1000).toFixed(0)}s (wall clock) for expiry...`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  if (o.pushRound && o.settlePrice !== undefined) await o.pushRound(o.settlePrice);

  // --- computeSettlementHint (binary search getRoundData) + settle ----------------
  let hint = await findSettlementRound(ctx.pub, o.tokens.feed, o.expiry);
  const hintDeadline = Date.now() + 45 * 60_000;
  while (!hint && !o.warp) {
    if (Date.now() > hintDeadline) throw new Error("no feed round with updatedAt >= expiry appeared within 45min");
    console.log("  waiting for first feed round >= expiry (30s poll)...");
    await new Promise((r) => setTimeout(r, 30_000));
    hint = await findSettlementRound(ctx.pub, o.tokens.feed, o.expiry);
  }
  if (!hint) throw new Error("no settlement round available (mock feed should have printed one — bug)");
  console.log(`  settlement hint: round ${hint.roundId} answer ${hint.answer} updatedAt ${hint.updatedAt}`);
  check("hint: updatedAt >= expiry", hint.updatedAt >= o.expiry, true);

  const pps = model.settle(hint.answer);
  await write(ctx, buyer, o.market, plumeMarketAbi, "settle", [sid, hint.roundId]);
  const s = await ctx.pub.readContract({ address: o.market, abi: plumeMarketAbi, functionName: "series", args: [sid] });
  check("settle: settled flag", s[2], true);
  check("settle: payoutPerOption", s[3], pps);
  await expectRevert(ctx, buyer, o.market, "settle", [sid, hint.roundId], "AlreadySettled", "second settle reverts AlreadySettled");

  // --- redeem (both holders) + reclaim (writer) ------------------------------------
  for (const [tag, who, addr] of [
    ["holder", holder, H],
    ["buyer", buyer, B],
  ] as const) {
    const bal = (await balances(ctx, seriesTokenAddr, [addr]))[0]!;
    if (bal === 0n) continue;
    const owed = model.redeem(bal); // FULL formula amount (pre-fee)
    const fee = model.settlementFee(owed);
    const [c0, t0] = await balances(ctx, collateralToken, [addr, treasury]);
    await write(ctx, who, o.market, plumeMarketAbi, "redeem", [sid, bal]);
    const [c1, t1] = await balances(ctx, collateralToken, [addr, treasury]);
    check(`redeem(${tag}): payout minus ${model.settlementFeeBps}bps settlement fee`, c1! - c0!, owed - fee);
    check(`redeem(${tag}): treasury settlement-fee delta`, t1! - t0!, fee);
  }
  check(
    "redeem: series totalSupply fully burned",
    await ctx.pub.readContract({ address: seriesTokenAddr, abi: erc20Abi, functionName: "totalSupply" }),
    0n,
  );

  {
    // Fee-neutrality proof: the model's reclaim math contains NO fee terms
    // (identical to the pre-fee build) — an exact match here proves the
    // writer's collateral path is byte-for-byte unaffected by fees.
    const expected = model.reclaim(W);
    const [c0] = await balances(ctx, collateralToken, [W]);
    await write(ctx, writer, o.market, plumeMarketAbi, "reclaim", [sid]);
    const [c1] = await balances(ctx, collateralToken, [W]);
    check("reclaim: writer collateral returned (fee-neutral, pre-fee math)", c1! - c0!, expected);
  }

  const lockedEnd = await ctx.pub.readContract({ address: o.market, abi: plumeMarketAbi, functionName: "totalLocked" });
  check("end: totalLocked back to start (dust stays in contract, never leaves)", lockedEnd >= lockedStart, true);
  console.log(`  totalLocked start ${lockedStart} -> end ${lockedEnd} (diff = retained dust ${lockedEnd - lockedStart})`);
}

// ------------------------------------------------------------------- fork mode

async function forkMode(cli: Cli): Promise<void> {
  const forkUrl = cli.anvilFork === "" ? robinhoodMainnet.rpcUrls.default.http[0]! : cli.anvilFork!;
  note(`FORK MODE: anvil --fork-url ${forkUrl} (read-only fork; no live transactions)`);
  const anvil = await spawnAnvilFork(forkUrl, cli.port);
  try {
    const chain = robinhoodMainnet;
    const c = makeClients(anvil.rpcUrl, chain);
    const accounts = ANVIL_KEYS.map((k) => privateKeyToAccount(k));
    const mkWallet = (a: Account) => createWalletClient({ chain, transport: http(anvil.rpcUrl), account: a });
    const wallets: Wallets = {
      writer: { account: accounts[0]!, wallet: mkWallet(accounts[0]!) },
      buyer: { account: accounts[1]!, wallet: mkWallet(accounts[1]!) },
      holder: { account: accounts[2]!, wallet: mkWallet(accounts[2]!) },
    };
    const ctx: Ctx = { pub: c.pub, chain, wallets, cheats: c };
    for (const a of accounts) await c.test.setBalance({ address: a.address, value: 100n * 10n ** 18n });

    const NVDA = MAINNET.tokens.NVDA as Hex0x;
    const USDG = MAINNET.tokens.USDG as Hex0x;
    const FEED = MAINNET.feeds.NVDA as Hex0x;

    // deal-style funding on the fork (slot finder; fallback documented in lib/anvil.ts)
    note("funding wallets via anvil_setStorageAt slot finder");
    const nvdaSlot = await findBalanceSlot(c, NVDA, accounts[0]!.address as Hex0x);
    const usdgSlot = await findBalanceSlot(c, USDG, accounts[0]!.address as Hex0x);
    const qd = await c.pub.readContract({ address: USDG, abi: erc20Abi, functionName: "decimals" });
    for (const a of accounts) {
      await deal(c, NVDA, nvdaSlot, a.address as Hex0x, 1000n * 10n ** 18n);
      await deal(c, USDG, usdgSlot, a.address as Hex0x, 1_000_000n * 10n ** BigInt(qd));
    }
    console.log("  funded 3 wallets: 1000 NVDA + 1,000,000 USDG each");

    // deploy fee stack + factory + markets from forge artifacts
    note("deploying fee stack (MockPLM + FeeTreasury) + PlumeFactory (forge out/ artifacts)");
    const deployArtifact = async (rel: string, args: readonly unknown[], label: string): Promise<Hex0x> => {
      const art = loadArtifact(REPO_ROOT, rel);
      const hash = await wallets.writer.wallet.deployContract({
        abi: art.abi,
        bytecode: art.bytecode,
        args: args as never,
        account: accounts[0]!,
        chain,
      });
      const addr = (await c.pub.waitForTransactionReceipt({ hash })).contractAddress as Hex0x;
      console.log(`  ${label}: ${addr}`);
      return addr;
    };

    // feeSetter is a DISTINCT address whose key we never load — the fee-rate
    // legs must go through anvil impersonation, exactly like they would
    // against a live fork where the real feeSetter's key is not ours.
    // (anvil dev account #7 — well-known test address, never funded anywhere real)
    const FEE_SETTER: Hex0x = "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955";
    const REVENUE_WALLET: Hex0x = "0x976EA74026E726554dB657fA54763abd0C3a0aa9"; // anvil dev #6, label only
    const mockPlm = await deployArtifact("Mocks.sol/MockPLM.json", [], "MockPLM (fork rehearsal)");
    const feeTreasury = await deployArtifact(
      "FeeTreasury.sol/FeeTreasury.json",
      [REVENUE_WALLET, mockPlm, FEE_SETTER, 5000, false], // launch burn share 50%; MockPLM has a real burn()
      "FeeTreasury",
    );
    const callDeployer = await deployArtifact("PlumeDeployers.sol/PlumeCallDeployer.json", [], "PlumeCallDeployer");
    const putDeployer = await deployArtifact("PlumeDeployers.sol/PlumePutDeployer.json", [], "PlumePutDeployer");
    const factory = await deployArtifact(
      "PlumeFactory.sol/PlumeFactory.json",
      [USDG, callDeployer, putDeployer, feeTreasury, FEE_SETTER, 100, 300], // launch rates 1% / 3%
      "PlumeFactory",
    );

    // Impersonated feeSetter wallet (no key held — anvil json-rpc account).
    await c.test.impersonateAccount({ address: FEE_SETTER });
    await c.test.setBalance({ address: FEE_SETTER, value: 10n ** 18n });
    const feeSetterWallet = createWalletClient({ chain, transport: http(anvil.rpcUrl) });
    const setFeesOn =
      (market: Hex0x) =>
      async (premiumBps: number, settlementBps: number): Promise<void> => {
        const hash = await feeSetterWallet.writeContract({
          address: market,
          abi: plumeMarketAbi,
          functionName: "setFees",
          args: [premiumBps, settlementBps],
          account: FEE_SETTER,
          chain,
        });
        const rc = await c.pub.waitForTransactionReceipt({ hash });
        if (rc.status !== "success") throw new Error(`setFees(${premiumBps},${settlementBps}) reverted on ${market}`);
        console.log(`  [feeSetter impersonated] setFees(${premiumBps}, ${settlementBps}) on ${market}`);
      };

    const maxCall = 1000n * 10n ** 18n;
    const maxPut = 10_000_000n * 10n ** BigInt(qd);
    const deployMarket = async (feed: Hex0x): Promise<{ call: Hex0x; put: Hex0x }> => {
      const { result } = await write(ctx, wallets.writer, factory, plumeFactoryAbi, "deployMarket", [NVDA, feed, maxCall, maxPut]);
      const [call, put] = result as [Hex0x, Hex0x];
      return { call, put };
    };

    // ---- market pair R: REAL Chainlink feed — pre-expiry legs -----------------
    const real = await deployMarket(FEED);
    console.log(`  real-feed markets: call ${real.call} put ${real.put}`);
    const latest = await readLatestRound(c.pub, FEED);
    const S0 = latest.answer;
    const nowTs = (await c.pub.getBlock()).timestamp;
    console.log(`  real feed: S=${S0} updatedAt=${latest.updatedAt} (age ${nowTs - latest.updatedAt}s)`);
    const expiryR = nowTs + BigInt(cli.expiryOffset);
    const tokensR: TokenRefs = { underlying: NVDA, quote: USDG, feed: FEED };
    const prem = 3n * 10n ** BigInt(qd); // 3 USDG per option

    await runLifecycle(ctx, {
      kind: "call",
      market: real.call,
      tokens: tokensR,
      strike: (S0 * 95n) / 100n,
      expiry: expiryR,
      premiumPerOption: prem,
      preExpiryOnly: true,
      skipExerciseIfStale: true,
    });
    await runLifecycle(ctx, {
      kind: "put",
      market: real.put,
      tokens: tokensR,
      strike: (S0 * 105n) / 100n,
      expiry: expiryR,
      premiumPerOption: prem,
      preExpiryOnly: true,
      skipExerciseIfStale: true,
    });

    // ---- market pair M: MockFeed — FULL lifecycle incl. settlement ------------
    note("deploying MockFeed(8) for the full-lifecycle pair (mock feed, REAL tokens)");
    const mockArt = loadArtifact(REPO_ROOT, "Mocks.sol/MockFeed.json");
    const mockHash = await wallets.writer.wallet.deployContract({
      abi: mockArt.abi,
      bytecode: mockArt.bytecode,
      args: [8],
      account: accounts[0]!,
      chain,
    });
    const mockFeed = (await c.pub.waitForTransactionReceipt({ hash: mockHash })).contractAddress as Hex0x;
    const pushRound = async (answer: bigint) => {
      await write(ctx, wallets.writer, mockFeed, mockFeedAbi, "pushRound", [answer]);
    };
    await pushRound(S0); // seed with the real market price
    const mock = await deployMarket(mockFeed);
    console.log(`  mock-feed markets: call ${mock.call} put ${mock.put} (feed ${mockFeed})`);

    const warp = async (seconds: bigint) => {
      await c.test.increaseTime({ seconds: Number(seconds) });
      await c.test.mine({ blocks: 1 });
    };
    const tokensM: TokenRefs = { underlying: NVDA, quote: USDG, feed: mockFeed };
    const nowTs2 = (await c.pub.getBlock()).timestamp;

    await runLifecycle(ctx, {
      kind: "call",
      market: mock.call,
      tokens: tokensM,
      strike: (S0 * 95n) / 100n,
      expiry: nowTs2 + BigInt(cli.expiryOffset),
      premiumPerOption: prem,
      warp,
      pushRound,
      exercisePrice: (S0 * 105n) / 100n, // ITM for the call exercise leg
      settlePrice: (S0 * 110n) / 100n, // ITM at expiry
      feeLeg: { setFees: setFeesOn(mock.call), changedPremiumBps: 200, changedSettlementBps: 500 },
    });

    const nowTs3 = (await c.pub.getBlock()).timestamp;
    await runLifecycle(ctx, {
      kind: "put",
      market: mock.put,
      tokens: tokensM,
      strike: (S0 * 105n) / 100n,
      expiry: nowTs3 + BigInt(cli.expiryOffset),
      premiumPerOption: prem,
      warp,
      pushRound,
      exercisePrice: (S0 * 95n) / 100n, // ITM for the put exercise leg
      settlePrice: (S0 * 90n) / 100n,
      feeLeg: { setFees: setFeesOn(mock.put), changedPremiumBps: 200, changedSettlementBps: 500 },
    });
  } finally {
    anvil.stop();
  }
}

// ------------------------------------------------------------------- live mode

async function liveMode(cli: Cli): Promise<void> {
  if (!cli.rpc) throw new Error("live mode needs --rpc (or use --anvil-fork)");
  if (!cli.marketCall && !cli.marketPut) throw new Error("live mode needs --market-call and/or --market-put");
  const keys = ["PRIVATE_KEY_WRITER", "PRIVATE_KEY_BUYER", "PRIVATE_KEY_HOLDER"].map((k) => {
    const v = process.env[k];
    if (!v) throw new Error(`live mode needs env ${k} (throwaway key, pre-funded)`);
    return v as Hex0x;
  });
  const probe = makeClients(cli.rpc, robinhoodMainnet); // chain object corrected below
  const chainId = await probe.pub.getChainId();
  const chain = chainId === 4663 || chainId === 46630 || chainId === 31337 ? chainById(chainId) : robinhoodMainnet;
  if (chainId === 4663 && process.env.MAINNET_CONFIRM !== "I_HAVE_HUMAN_APPROVAL") {
    throw new Error("MAINNET GATE: refusing to run a LIVE mainnet cycle without MAINNET_CONFIRM=I_HAVE_HUMAN_APPROVAL");
  }
  const c = makeClients(cli.rpc, chain);
  const accounts = keys.map((k) => privateKeyToAccount(k));
  const mkWallet = (a: Account) => createWalletClient({ chain, transport: http(cli.rpc!), account: a });
  const ctx: Ctx = {
    pub: c.pub,
    chain,
    wallets: {
      writer: { account: accounts[0]!, wallet: mkWallet(accounts[0]!) },
      buyer: { account: accounts[1]!, wallet: mkWallet(accounts[1]!) },
      holder: { account: accounts[2]!, wallet: mkWallet(accounts[2]!) },
    },
  };

  for (const [kind, market] of [
    ["call", cli.marketCall],
    ["put", cli.marketPut],
  ] as const) {
    if (!market) continue;
    const [underlying, quote, feed] = await Promise.all([
      ctx.pub.readContract({ address: market, abi: plumeMarketAbi, functionName: "underlying" }),
      ctx.pub.readContract({ address: market, abi: plumeMarketAbi, functionName: "quote" }),
      ctx.pub.readContract({ address: market, abi: plumeMarketAbi, functionName: "feed" }),
    ]);
    const latest = await readLatestRound(ctx.pub, feed as Hex0x);
    const nowSec = BigInt(Math.floor(Date.now() / 1000));
    if (nowSec - latest.updatedAt > 25n * 60n) {
      throw new Error(
        `B2 interim staleness policy: feed ${feed} is ${nowSec - latest.updatedAt}s stale — ` +
          `run cycles only in verified-fresh windows (US market hours).`,
      );
    }
    const qd = await ctx.pub.readContract({ address: quote as Hex0x, abi: erc20Abi, functionName: "decimals" });
    const S0 = latest.answer;
    await runLifecycle(ctx, {
      kind,
      market,
      tokens: { underlying: underlying as Hex0x, quote: quote as Hex0x, feed: feed as Hex0x },
      strike: kind === "call" ? (S0 * 95n) / 100n : (S0 * 105n) / 100n,
      expiry: nowSec + BigInt(cli.expiryOffset),
      premiumPerOption: 3n * 10n ** BigInt(qd),
      skipExerciseIfStale: true,
    });
  }
}

// ------------------------------------------------------------------------ main

async function main(): Promise<void> {
  const cli = parseCli(process.argv.slice(2));
  if (cli.anvilFork !== undefined) await forkMode(cli);
  else await liveMode(cli);

  note(failures === 0 ? "E2E CYCLE PASSED — every asserted delta exact" : `E2E CYCLE FAILED — ${failures} assertion failure(s)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("\ne2e-cycle fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});

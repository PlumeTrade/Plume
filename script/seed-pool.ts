/**
 * seed-pool.ts — ██ OPERATOR-GATED — DO NOT RUN UNPROMPTED ██
 *
 * ============================================================================
 *  ██  OPERATOR GATE: this script exists but must NEVER be
 *  ██  executed without explicit operator approval for pool seeding. Plume does
 *  ██  NOT own liquidity as a product — this is one-off bootstrapping of a
 *  ██  single flagship series with bounded bootstrap liquidity, nothing more.
 *  ██  Running it is a real-money action on a live network.
 * ============================================================================
 *
 * Seeds a DEX pool of (series token / quote) through a UniswapV2-style router.
 *
 * IMPORTANT — NO DEX IS VERIFIED ON ROBINHOOD CHAIN YET (2026-07-08): neither
 * docs.robinhood.com/chain nor the Blockscout explorer document a canonical
 * DEX deployment. Therefore this script hardcodes NOTHING: the router comes
 * from env ROUTER_ADDRESS and MUST be verified by the operator on Blockscout
 * (source-verified UniswapV2Router02-compatible: addLiquidity(address,address,
 * uint,uint,uint,uint,address,uint)) before any run. Never guess addresses.
 *
 * Env (all required):
 *   SEED_POOL_CONFIRM   must equal I_AM_A_HUMAN_AND_I_APPROVE_POOL_SEEDING
 *   ROUTER_ADDRESS      operator-verified V2-style router on the target chain
 *   CHAIN_ID            4663 | 46630  (+ MAINNET_CONFIRM=I_HAVE_HUMAN_APPROVAL on 4663)
 *   SEEDER_PRIVATE_KEY  operator wallet holding the series tokens + quote
 *   SERIES_TOKEN        the option series ERC-20 (from seriesToken(seriesId))
 *   QUOTE_TOKEN         quote token (USDG)
 *   SERIES_AMOUNT       series-token wei to add (18dp)
 *   QUOTE_AMOUNT        quote wei to add (read decimals()!)
 *   [RPC_URL, SLIPPAGE_BPS default 100, DEADLINE_MINUTES default 10]
 *
 * Reminder for any UI copy near pools: option tokens decay toward expiry
 * value; providing DEX liquidity in them carries losses beyond normal
 * impermanent loss.
 */
import { createPublicClient, createWalletClient, http, parseAbi, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chainById, requireAddress, type Hex0x } from "./lib/chains";
import { erc20Abi } from "./lib/plume-abi";

const routerV2Abi = parseAbi([
  "function factory() external view returns (address)",
  "function addLiquidity(address tokenA, address tokenB, uint256 amountADesired, uint256 amountBDesired, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline) external returns (uint256 amountA, uint256 amountB, uint256 liquidity)",
]);

function banner(): void {
  const bar = "█".repeat(76);
  console.error(`\n${bar}`);
  console.error("██  OPERATOR GATE — POOL SEEDING. This spends real funds on a live");
  console.error("██  network and creates a public market in a DECAYING asset. Proceed only");
  console.error("██  with explicit operator approval. No DEX is verified on");
  console.error("██  Robinhood Chain yet — ROUTER_ADDRESS must be operator-verified first.");
  console.error(`${bar}\n`);
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`env ${name} required`);
  return v;
}

async function main(): Promise<void> {
  banner();
  if (process.env.SEED_POOL_CONFIRM !== "I_AM_A_HUMAN_AND_I_APPROVE_POOL_SEEDING") {
    throw new Error("OPERATOR GATE: set SEED_POOL_CONFIRM=I_AM_A_HUMAN_AND_I_APPROVE_POOL_SEEDING only after explicit operator approval.");
  }
  const chainId = Number(requireEnv("CHAIN_ID"));
  if (chainId === 4663 && process.env.MAINNET_CONFIRM !== "I_HAVE_HUMAN_APPROVAL") {
    throw new Error("MAINNET GATE: mainnet action refused without MAINNET_CONFIRM=I_HAVE_HUMAN_APPROVAL.");
  }
  const chain = chainById(chainId);
  const rpcUrl = process.env.RPC_URL ?? chain.rpcUrls.default.http[0]!;
  const router = requireAddress("ROUTER_ADDRESS", "operator-verified UniswapV2-style router (NO DEX verified on this chain yet)");
  const seriesToken = requireAddress("SERIES_TOKEN", "series ERC-20 to pool");
  const quoteToken = requireAddress("QUOTE_TOKEN", "quote token (USDG)");
  const seriesAmount = BigInt(requireEnv("SERIES_AMOUNT"));
  const quoteAmount = BigInt(requireEnv("QUOTE_AMOUNT"));
  const slippageBps = BigInt(process.env.SLIPPAGE_BPS ?? 100);
  const deadlineMin = Number(process.env.DEADLINE_MINUTES ?? 10);

  const account = privateKeyToAccount(requireEnv("SEEDER_PRIVATE_KEY") as Hex0x);
  const pub = createPublicClient({ chain, transport: http(rpcUrl) }) as PublicClient;
  const wallet = createWalletClient({ chain, transport: http(rpcUrl), account });

  // sanity: router must at least answer factory() — catches typos/non-routers
  const dexFactory = await pub.readContract({ address: router, abi: routerV2Abi, functionName: "factory" });
  console.log(`router ${router} reports factory ${dexFactory} — operator: confirm this matches the verified DEX docs.`);

  for (const [token, amount] of [
    [seriesToken, seriesAmount],
    [quoteToken, quoteAmount],
  ] as const) {
    const { request } = await pub.simulateContract({
      address: token,
      abi: erc20Abi,
      functionName: "approve",
      args: [router, amount],
      account,
    });
    await pub.waitForTransactionReceipt({ hash: await wallet.writeContract(request) });
  }

  const deadline = BigInt(Math.floor(Date.now() / 1000) + deadlineMin * 60);
  const minA = seriesAmount - (seriesAmount * slippageBps) / 10_000n;
  const minB = quoteAmount - (quoteAmount * slippageBps) / 10_000n;
  const { request } = await pub.simulateContract({
    address: router,
    abi: routerV2Abi,
    functionName: "addLiquidity",
    args: [seriesToken, quoteToken, seriesAmount, quoteAmount, minA, minB, account.address, deadline],
    account,
  });
  const hash = await wallet.writeContract(request);
  const rc = await pub.waitForTransactionReceipt({ hash });
  console.log(`addLiquidity ${rc.status} — tx ${hash}`);
  console.log("Record the pool in the calibration log (script/calibration-log.ts) so model-vs-pool comparisons pick it up.");
}

main().catch((err) => {
  console.error("seed-pool fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});

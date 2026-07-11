/**
 * treasury-ops.ts — operator CLI for FeeTreasury (bounded powers).
 *
 * Every mutating function on FeeTreasury is feeSetter-only, and the operator
 * can never send funds anywhere except the immutable revenueWallet (via
 * distribute) or into PLM burns (via buybackAndBurn) — this CLI is the
 * intended day-to-day driver for that bounded surface.
 *
 * Usage: tsx script/treasury-ops.ts <command> [args...]
 *
 *   status
 *       Read-only. Prints treasury immutables (revenueWallet, plm, feeSetter,
 *       burnViaDeadAddress), burnShareBps, PLM supply/dead-balance, and for
 *       every relevant token (deployments quote + each market's underlying +
 *       PLM + TOKENS env csv extras): balance, reserved-for-burn, available,
 *       minDistribution.
 *   distribute <token>
 *       Split the treasury's unreserved balance of <token>: burnShareBps into
 *       the one-way burn bucket, remainder to the immutable revenueWallet.
 *   buyback <feeToken> <amountIn> <minPlmOut> <router> [path...]
 *       Spend <amountIn> from the burn bucket of <feeToken>, swap to PLM via
 *       <router> (UniV2-style swapExactTokensForTokens) and burn everything
 *       received. Default path: <feeToken> -> PLM. The OPERATOR is
 *       responsible for a sane <minPlmOut> — never pass 0 on a real chain.
 *   set-burn-share <bps>
 *       Set burnShareBps (<= 10000, either direction; applies to future
 *       distributions; already-reserved burn funds stay reserved).
 *   set-min-distribution <token> <amount>
 *       Per-token dust threshold below which distribute reverts.
 *
 * <token>/<feeToken> accept a 0x address or a symbol resolvable from
 * deployments/{chainId}.json ("quote"/its symbol, an underlyingSymbol, "PLM").
 *
 * Env:
 *   CHAIN_ID                 4663 | 46630 | 31337
 *   RPC_URL                  optional override (defaults per chain)
 *   FEE_TREASURY             optional override; default from deployments/{chainId}.json
 *   FEE_SETTER_PRIVATE_KEY   required for mutating commands (the bounded operator key)
 *   MAINNET_CONFIRM          mutating commands on 4663 REQUIRE I_HAVE_HUMAN_APPROVAL
 *   TOKENS                   optional csv of extra token addresses for `status`
 */
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createPublicClient, createWalletClient, formatUnits, http, parseEventLogs, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chainById, type Hex0x } from "./lib/chains";
import { erc20Abi, feeTreasuryAbi } from "./lib/plume-abi";
import { readJsonFile } from "./lib/json-store";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEAD: Hex0x = "0x000000000000000000000000000000000000dEaD";

interface DeploymentsFile {
  chainId: number;
  quote: Hex0x;
  factory: Hex0x;
  plmToken?: Hex0x;
  feeTreasury?: Hex0x;
  markets: Array<{ underlyingSymbol: string; underlying: Hex0x }>;
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`env ${name} required`);
  return v;
}

function isAddress(s: string): s is Hex0x {
  return /^0x[0-9a-fA-F]{40}$/.test(s);
}

async function tokenMeta(pub: PublicClient, token: Hex0x): Promise<{ symbol: string; decimals: number }> {
  try {
    const [symbol, decimals] = await Promise.all([
      pub.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }),
      pub.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
    ]);
    return { symbol, decimals: Number(decimals) };
  } catch {
    return { symbol: "???", decimals: 18 };
  }
}

function fmt(amount: bigint, decimals: number): string {
  return `${amount} (${formatUnits(amount, decimals)})`;
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command) {
    console.error("usage: tsx script/treasury-ops.ts status | distribute <token> | buyback <feeToken> <amountIn> <minPlmOut> <router> [path...] | set-burn-share <bps> | set-min-distribution <token> <amount>");
    process.exit(2);
  }

  const chainId = Number(requireEnv("CHAIN_ID"));
  const chain = chainById(chainId);
  const rpcUrl = process.env.RPC_URL ?? chain.rpcUrls.default.http[0]!;
  const pub = createPublicClient({ chain, transport: http(rpcUrl) }) as PublicClient;

  const dep = readJsonFile<DeploymentsFile | null>(resolve(REPO_ROOT, "deployments", `${chainId}.json`), null);
  const treasury = (process.env.FEE_TREASURY as Hex0x | undefined) ?? dep?.feeTreasury;
  if (!treasury || !isAddress(treasury)) {
    throw new Error(`no FeeTreasury address: set FEE_TREASURY or deploy first (deployments/${chainId}.json has none)`);
  }

  const [revenueWallet, plm, feeSetter, burnViaDeadAddress, burnShareBps] = await Promise.all([
    pub.readContract({ address: treasury, abi: feeTreasuryAbi, functionName: "revenueWallet" }),
    pub.readContract({ address: treasury, abi: feeTreasuryAbi, functionName: "plm" }),
    pub.readContract({ address: treasury, abi: feeTreasuryAbi, functionName: "feeSetter" }),
    pub.readContract({ address: treasury, abi: feeTreasuryAbi, functionName: "burnViaDeadAddress" }),
    pub.readContract({ address: treasury, abi: feeTreasuryAbi, functionName: "burnShareBps" }),
  ]);

  /** Resolve a CLI token arg: 0x address, or symbol from deployments/PLM. */
  const resolveToken = (arg: string): Hex0x => {
    if (isAddress(arg)) return arg;
    const up = arg.toUpperCase();
    if (up === "PLM") return plm as Hex0x;
    if (dep) {
      if (up === "QUOTE") return dep.quote;
      const m = dep.markets.find((x) => x.underlyingSymbol.toUpperCase() === up);
      if (m) return m.underlying;
    }
    throw new Error(`cannot resolve token "${arg}" — pass a 0x address or a symbol from deployments/${chainId}.json (or "quote"/"PLM")`);
  };

  // ---------------------------------------------------------------- status ----
  if (command === "status") {
    console.log(`FeeTreasury ${treasury} on ${chain.name} (chain ${chainId})`);
    console.log(`  revenueWallet (immutable): ${revenueWallet}`);
    console.log(`  feeSetter     (immutable): ${feeSetter}`);
    console.log(`  plm           (immutable): ${plm}`);
    console.log(`  burnViaDeadAddress:        ${burnViaDeadAddress}`);
    console.log(`  burnShareBps:              ${burnShareBps} (${Number(burnShareBps) / 100}% of distributions -> burn bucket)`);

    const plmMeta = await tokenMeta(pub, plm as Hex0x);
    const [plmSupply, plmDead] = await Promise.all([
      pub.readContract({ address: plm as Hex0x, abi: erc20Abi, functionName: "totalSupply" }),
      pub.readContract({ address: plm as Hex0x, abi: erc20Abi, functionName: "balanceOf", args: [DEAD] }),
    ]);
    console.log(`  PLM totalSupply:           ${fmt(plmSupply, plmMeta.decimals)}`);
    console.log(`  PLM dead-address balance:  ${fmt(plmDead, plmMeta.decimals)}${burnViaDeadAddress ? "  <- burn tracking" : ""}`);

    const tokens = new Map<string, Hex0x>();
    if (dep) {
      tokens.set(dep.quote.toLowerCase(), dep.quote);
      for (const m of dep.markets) tokens.set(m.underlying.toLowerCase(), m.underlying);
    }
    tokens.set((plm as string).toLowerCase(), plm as Hex0x);
    for (const extra of (process.env.TOKENS ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
      if (!isAddress(extra)) throw new Error(`TOKENS env: invalid address ${extra}`);
      tokens.set(extra.toLowerCase(), extra);
    }

    console.log(`\n  per-token (balance / reserved-for-burn / available / minDistribution):`);
    for (const token of tokens.values()) {
      const meta = await tokenMeta(pub, token);
      const [bal, reserved, minDist] = await Promise.all([
        pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [treasury] }),
        pub.readContract({ address: treasury, abi: feeTreasuryAbi, functionName: "reserved", args: [token] }),
        pub.readContract({ address: treasury, abi: feeTreasuryAbi, functionName: "minDistribution", args: [token] }),
      ]);
      console.log(`    ${meta.symbol.padEnd(10)} ${token}`);
      console.log(`      balance:   ${fmt(bal, meta.decimals)}`);
      console.log(`      reserved:  ${fmt(reserved, meta.decimals)}  (burn bucket — one-way)`);
      console.log(`      available: ${fmt(bal - reserved, meta.decimals)}  (next distribute splits ${burnShareBps}/${10_000 - Number(burnShareBps)} bps)`);
      console.log(`      minDistribution: ${fmt(minDist, meta.decimals)}`);
    }
    return;
  }

  // ------------------------------------------------------------- mutations ----
  const pk = requireEnv("FEE_SETTER_PRIVATE_KEY");
  if (!/^0x[0-9a-fA-F]{64}$/.test(pk)) throw new Error("FEE_SETTER_PRIVATE_KEY must be 0x + 64 hex");
  if (chainId === 4663 && process.env.MAINNET_CONFIRM !== "I_HAVE_HUMAN_APPROVAL") {
    throw new Error(
      "MAINNET GATE: mainnet treasury operations refused. Get explicit operator approval, then set MAINNET_CONFIRM=I_HAVE_HUMAN_APPROVAL.",
    );
  }
  const account = privateKeyToAccount(pk as Hex0x);
  if (account.address.toLowerCase() !== (feeSetter as string).toLowerCase()) {
    throw new Error(`FEE_SETTER_PRIVATE_KEY resolves to ${account.address}, but the treasury's feeSetter is ${feeSetter}`);
  }
  const wallet = createWalletClient({ chain, transport: http(rpcUrl), account });

  const send = async (functionName: "distribute" | "buybackAndBurn" | "setBurnShare" | "setMinDistribution", fnArgs: readonly unknown[]) => {
    const { request } = await pub.simulateContract({
      address: treasury,
      abi: feeTreasuryAbi,
      functionName: functionName as never,
      args: fnArgs as never,
      account,
    });
    const hash = await wallet.writeContract(request as never);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${functionName} reverted post-simulation (${hash})`);
    console.log(`${functionName} ok: tx ${hash}`);
    return receipt;
  };

  if (command === "distribute") {
    const token = resolveToken(args[0] ?? "");
    const meta = await tokenMeta(pub, token);
    const receipt = await send("distribute", [token]);
    const [ev] = parseEventLogs({ abi: feeTreasuryAbi, logs: receipt.logs, eventName: "Distributed" });
    if (ev) {
      console.log(`  ${meta.symbol}: ${fmt(ev.args.toBurnBucket, meta.decimals)} -> burn bucket (reserved, one-way)`);
      console.log(`  ${meta.symbol}: ${fmt(ev.args.toRevenue, meta.decimals)} -> revenueWallet ${revenueWallet}`);
    }
    return;
  }

  if (command === "buyback") {
    const [feeTokenArg, amountInArg, minPlmOutArg, routerArg, ...pathArgs] = args;
    if (!feeTokenArg || !amountInArg || minPlmOutArg === undefined || !routerArg) {
      throw new Error("usage: buyback <feeToken> <amountIn> <minPlmOut> <router> [path...]");
    }
    const feeToken = resolveToken(feeTokenArg);
    const amountIn = BigInt(amountInArg);
    const minPlmOut = BigInt(minPlmOutArg);
    if (!isAddress(routerArg)) throw new Error(`router must be an address, got ${routerArg}`);
    const path: Hex0x[] = pathArgs.length > 0 ? pathArgs.map((p) => resolveToken(p)) : [feeToken, plm as Hex0x];
    if (path[0]!.toLowerCase() !== feeToken.toLowerCase() || path[path.length - 1]!.toLowerCase() !== (plm as string).toLowerCase()) {
      throw new Error(`path must start at feeToken and end at PLM (contract enforces BadPath too): ${path.join(" -> ")}`);
    }
    if (minPlmOut === 0n && chainId !== 31337) {
      console.warn("WARNING: minPlmOut=0 gives the swap NO slippage protection — operator owns this risk (fine only on local rehearsals).");
    }
    const meta = await tokenMeta(pub, feeToken);
    const plmMeta = await tokenMeta(pub, plm as Hex0x);
    const supplyBefore = await pub.readContract({ address: plm as Hex0x, abi: erc20Abi, functionName: "totalSupply" });
    const deadBefore = await pub.readContract({ address: plm as Hex0x, abi: erc20Abi, functionName: "balanceOf", args: [DEAD] });
    console.log(`buyback: ${fmt(amountIn, meta.decimals)} ${meta.symbol} -> PLM via ${routerArg}, path ${path.join(" -> ")}, minPlmOut ${minPlmOut}`);
    const receipt = await send("buybackAndBurn", [feeToken, amountIn, minPlmOut, path, routerArg]);
    const [ev] = parseEventLogs({ abi: feeTreasuryAbi, logs: receipt.logs, eventName: "BoughtBackAndBurned" });
    const supplyAfter = await pub.readContract({ address: plm as Hex0x, abi: erc20Abi, functionName: "totalSupply" });
    const deadAfter = await pub.readContract({ address: plm as Hex0x, abi: erc20Abi, functionName: "balanceOf", args: [DEAD] });
    if (ev) console.log(`  PLM burned: ${fmt(ev.args.plmBurned, plmMeta.decimals)}`);
    console.log(`  PLM totalSupply: ${supplyBefore} -> ${supplyAfter} (Δ ${supplyAfter - supplyBefore})`);
    console.log(`  PLM dead balance: ${deadBefore} -> ${deadAfter} (Δ ${deadAfter - deadBefore})${burnViaDeadAddress ? "  <- burn tracking" : ""}`);
    return;
  }

  if (command === "set-burn-share") {
    const bps = Number(args[0]);
    if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new Error(`set-burn-share: bps must be an integer in [0,10000], got ${args[0]}`);
    await send("setBurnShare", [bps]);
    console.log(`  burnShareBps: ${burnShareBps} -> ${bps} (applies to FUTURE distributions; reserved funds stay reserved)`);
    return;
  }

  if (command === "set-min-distribution") {
    const token = resolveToken(args[0] ?? "");
    if (args[1] === undefined) throw new Error("usage: set-min-distribution <token> <amount>");
    const amount = BigInt(args[1]);
    await send("setMinDistribution", [token, amount]);
    console.log(`  minDistribution[${token}] = ${amount}`);
    return;
  }

  throw new Error(`unknown command "${command}"`);
}

main().catch((err) => {
  console.error("treasury-ops fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});

/**
 * deploy-market.ts — fee-stack + factory + market deployment (viem, forge artifacts).
 *
 * Steps:
 *   1. resolve PLM:
 *        - PLM_ADDRESS set  -> verify on-chain (totalSupply>0, decimals==18) and
 *          PROBE burn(uint256) semantics via eth_call simulation to decide
 *          FeeTreasury's `burnViaDeadAddress` (decision rule documented in
 *          script/lib/plm.ts: code-inject a probe contract with state overrides,
 *          burn 1 PLM in simulation; only a successful burn that decrements
 *          totalSupply by exactly the burned amount counts as a real burn;
 *          anything else -> dead-address burns; inconclusive -> HARD STOP until
 *          the operator sets PLM_BURN_STYLE=burn|dead);
 *        - PLM_ADDRESS unset -> TESTNET/LOCAL ONLY: deploy MockPLM from
 *          out/Mocks.sol/MockPLM.json (fixed 10M supply, real burn()), loudly
 *          labeled TESTNET-ONLY. Mainnet REFUSES to run without PLM_ADDRESS.
 *   2. deploy FeeTreasury(revenueWallet, plm, feeSetter, burnShareBps,
 *      burnViaDeadAddress) unless FEE_TREASURY reuses an existing one;
 *   3. deploy PlumeFactory with the 7-arg constructor
 *      (quote, callDeployer, putDeployer, feeTreasury, feeSetter,
 *       premiumFeeBps, settlementFeeBps), unless FACTORY_ADDRESS reuses one
 *      (fee params are then READ from the factory, env values ignored);
 *   4. factory.deployMarket(underlying, feed, maxCallCollateral, maxPutCollateral);
 *   5. merge into deployments/{chainId}.json (extended schema — top-level
 *      `plmToken` + `feeTreasury`; deployments/README.md); script-written only;
 *   6. Blockscout verification: MockPLM (if deployed here), FeeTreasury
 *      (constructor args!), deployers, factory (7-arg encoding), call/put
 *      markets (8-arg encoding incl. fee params), seriesToken implementation.
 *
 * GATES / GUARDS
 *   - MAINNET (4663) refuses to run unless MAINNET_CONFIRM=I_HAVE_HUMAN_APPROVAL.
 *   - MAINNET refuses to run unless PLM_ADDRESS, REVENUE_WALLET and FEE_SETTER
 *     are ALL explicitly set (operator-supplied; NO defaults on chain 4663).
 *     When FEE_TREASURY/FACTORY_ADDRESS are reused on mainnet, these env vars
 *     are cross-checked against the deployed contracts' immutables.
 *   - EIP-170 pre-flight on every artifact broadcast here.
 *   - Addresses come from env/chains.ts provenance — never guessed.
 *
 * Env:
 *   DEPLOYER_PRIVATE_KEY  funded key for the target chain
 *   CHAIN_ID              4663 | 46630 | 31337 (local rehearsal)
 *   RPC_URL               optional override (defaults per chain)
 *   QUOTE                 quote token (USDG or mock) — required for new factory
 *   --- fee stack ---
 *   PLM_ADDRESS           ALREADY-DEPLOYED PLM token (REQUIRED on mainnet;
 *                         testnet/local fallback: deploys MockPLM, TESTNET-ONLY)
 *   PLM_BURN_STYLE        optional operator override when the probe is inconclusive:
 *                         "burn" (burn() decrements totalSupply) | "dead" (0x…dEaD)
 *   REVENUE_WALLET        immutable fee-revenue recipient (REQUIRED on mainnet;
 *                         testnet/local default: deployer, TESTNET-ONLY)
 *   FEE_SETTER            bounded operator address (REQUIRED on mainnet;
 *                         testnet/local default: deployer, TESTNET-ONLY)
 *   BURN_SHARE_BPS        default 5000 (50% of distributed fees -> burn bucket)
 *   FEE_TREASURY          optional: reuse an existing FeeTreasury (skips 1-2)
 *   PREMIUM_FEE_BPS       default 100 (1%; hard cap 500 enforced on-chain)
 *   SETTLEMENT_FEE_BPS    default 300 (3%; hard cap 1000 enforced on-chain)
 *   --- factory / market ---
 *   FACTORY_ADDRESS       optional: reuse an existing factory (skips steps 1-3)
 *   UNDERLYING, FEED      market pair to deploy (skip both for factory-only)
 *   UNDERLYING_SYMBOL     symbol recorded in deployments.json (e.g. NVDA)
 *   MAX_CALL_COLLATERAL   cap in UNDERLYING wei   (launch: 25 NVDA = 25e18)
 *   MAX_PUT_COLLATERAL    cap in QUOTE wei        (launch: 5,000 USDG = 5e9 at 6dp — read decimals()!)
 *   MAINNET_CONFIRM       must equal I_HAVE_HUMAN_APPROVAL on 4663
 *   SKIP_VERIFY=1         skip Blockscout verification (e.g. local anvil)
 *
 * Blockscout constructor-args encoding:
 *   forge verify-contract needs --constructor-args as the raw ABI encoding of
 *   the constructor parameters (no selector); computed with viem's
 *   encodeAbiParameters — equivalent to `cast abi-encode "constructor(...)"`.
 *   PlumeFactory: (address quote, address callDeployer, address putDeployer,
 *   address feeTreasury, address feeSetter, uint16 premiumFeeBps,
 *   uint16 settlementFeeBps). FeeTreasury: (address revenueWallet, address plm,
 *   address feeSetter, uint16 burnShareBps, bool burnViaDeadAddress).
 *   PlumeCall/PlumePut: (address underlying, address quote, address feed,
 *   uint256 maxCollateral, address feeTreasury, address feeSetter,
 *   uint16 premiumFeeBps, uint16 settlementFeeBps) — bps as READ from the
 *   factory (its immutables at deployMarket time), not from env. MockPLM and
 *   PlumeSeriesToken implementation: no constructor args.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createPublicClient, createWalletClient, encodeAbiParameters, http, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { BLOCKSCOUT_API, chainById, requireAddress, optionalAddress, type Hex0x } from "./lib/chains";
import { plumeFactoryAbi, feeTreasuryAbi, erc20Abi } from "./lib/plume-abi";
import { loadArtifact } from "./lib/anvil";
import { probeBurnSemantics, verifyPlmBasics } from "./lib/plm";
import { readJsonFile, writeJsonAtomic } from "./lib/json-store";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EIP170_LIMIT = 24_576;

const tokenImplAbi = [
  { type: "function", name: "tokenImplementation", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

function runtimeSize(repoRoot: string, artifactRel: string): number {
  const raw = readJsonFile<{ deployedBytecode?: { object?: string } }>(resolve(repoRoot, "out", artifactRel), {});
  const code = raw.deployedBytecode?.object ?? "0x";
  return (code.length - 2) / 2;
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`env ${name} required`);
  return v;
}

function banner(lines: string[]): void {
  const bar = "=".repeat(74);
  console.warn(`\n${bar}\n${lines.map((l) => ` ${l}`).join("\n")}\n${bar}\n`);
}

interface VerifyJob {
  address: Hex0x;
  contract: string; // path:Name for forge
  constructorArgs: Hex0x; // raw abi encoding, no selector
}

function blockscoutVerify(chainId: number, jobs: VerifyJob[]): void {
  const apiUrl = BLOCKSCOUT_API[chainId];
  if (!apiUrl) throw new Error(`no Blockscout API known for chain ${chainId}`);
  for (const j of jobs) {
    console.log(`[verify] ${j.contract} @ ${j.address}`);
    try {
      execFileSync(
        "forge",
        [
          "verify-contract",
          j.address,
          j.contract,
          "--verifier",
          "blockscout",
          "--verifier-url",
          apiUrl,
          ...(j.constructorArgs !== "0x" ? ["--constructor-args", j.constructorArgs] : []),
          "--watch",
        ],
        { cwd: REPO_ROOT, stdio: "inherit", env: process.env },
      );
    } catch {
      console.error(
        `[verify] FAILED for ${j.address} — rerun manually:\n` +
          `  forge verify-contract ${j.address} ${j.contract} --verifier blockscout --verifier-url ${apiUrl}` +
          (j.constructorArgs !== "0x" ? ` --constructor-args ${j.constructorArgs}` : ""),
      );
    }
  }
}

async function main(): Promise<void> {
  const chainId = Number(requireEnv("CHAIN_ID"));
  const chain = chainById(chainId);
  const isMainnet = chainId === 4663;
  if (isMainnet && process.env.MAINNET_CONFIRM !== "I_HAVE_HUMAN_APPROVAL") {
    throw new Error(
      "MAINNET GATE: mainnet deploy refused. Get explicit operator approval, then set MAINNET_CONFIRM=I_HAVE_HUMAN_APPROVAL.",
    );
  }
  // MAINNET GUARD: PLM / revenueWallet / feeSetter must be explicitly supplied on mainnet.
  // No defaults exist on chain 4663 — refuse before touching anything.
  if (isMainnet) {
    const missing = ["PLM_ADDRESS", "REVENUE_WALLET", "FEE_SETTER"].filter((k) => !process.env[k]);
    if (missing.length > 0) {
      throw new Error(
        `MAINNET GUARD: mainnet deploy refused — ${missing.join(", ")} must be EXPLICITLY set by the operator ` +
          `(already-deployed PLM token, immutable revenue wallet, bounded fee-setter). No defaults on chain 4663.`,
      );
    }
  }

  // EIP-170 pre-flight. Local-anvil rehearsals may bypass it ONLY against a
  // loopback RPC — the guard checks the URL, so real endpoints can never be
  // waved through.
  const rpcForGuard = process.env.RPC_URL ?? chain.rpcUrls.default.http[0]!;
  const oversizeOverride =
    process.env.UNSAFE_ALLOW_OVERSIZE === "LOCAL_ANVIL_ONLY" && /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(rpcForGuard);
  if (oversizeOverride) {
    console.warn("[deploy] WARNING: EIP-170 pre-flight bypassed for LOCAL ANVIL rehearsal only.");
  }
  for (const [rel, name] of [
    ["PlumeFactory.sol/PlumeFactory.json", "PlumeFactory"],
    ["PlumeDeployers.sol/PlumeCallDeployer.json", "PlumeCallDeployer"],
    ["PlumeDeployers.sol/PlumePutDeployer.json", "PlumePutDeployer"],
    ["PlumeCall.sol/PlumeCall.json", "PlumeCall"],
    ["PlumePut.sol/PlumePut.json", "PlumePut"],
    ["FeeTreasury.sol/FeeTreasury.json", "FeeTreasury"],
  ] as const) {
    const size = runtimeSize(REPO_ROOT, rel);
    if (size === 0) throw new Error(`artifact out/${rel} missing or empty — run: forge build`);
    if (size > EIP170_LIMIT && !oversizeOverride) {
      throw new Error(
        `${name} runtime is ${size} B > EIP-170 limit ${EIP170_LIMIT} B — undeployable on ${chain.name}. Refusing to broadcast.`,
      );
    }
  }

  const rpcUrl = process.env.RPC_URL ?? chain.rpcUrls.default.http[0]!;
  const account = privateKeyToAccount(requireEnv("DEPLOYER_PRIVATE_KEY") as Hex0x);
  const pub = createPublicClient({ chain, transport: http(rpcUrl) }) as PublicClient;
  const wallet = createWalletClient({ chain, transport: http(rpcUrl), account });
  console.log(`deployer ${account.address} on ${chain.name} (${rpcUrl})`);

  const deployFromArtifact = async (rel: string, args: readonly unknown[], label: string): Promise<Hex0x> => {
    const art = loadArtifact(REPO_ROOT, rel);
    const hash = await wallet.deployContract({ abi: art.abi, bytecode: art.bytecode, args: args as never, account, chain });
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (rc.status !== "success" || !rc.contractAddress) throw new Error(`${label} deploy failed (${hash})`);
    console.log(`${label} deployed: ${rc.contractAddress}`);
    return rc.contractAddress as Hex0x;
  };

  const deployBlock = Number(await pub.getBlockNumber());

  // ---- 1+2. fee stack: PLM + FeeTreasury -------------------------------------
  // Resolved BEFORE the factory because the factory constructor embeds the
  // treasury address as an immutable.
  let factory = optionalAddress("FACTORY_ADDRESS");
  let feeTreasury = optionalAddress("FEE_TREASURY");
  let plm: Hex0x | undefined;
  let plmFreshlyDeployed = false;
  let treasuryFreshlyDeployed = false;
  let treasuryArgs: { revenueWallet: Hex0x; feeSetter: Hex0x; burnShareBps: number; burnViaDeadAddress: boolean } | undefined;

  if (factory) {
    // Fee params are the reused factory's immutables — read, don't re-derive.
    feeTreasury = (await pub.readContract({ address: factory, abi: plumeFactoryAbi, functionName: "feeTreasury" })) as Hex0x;
    plm = (await pub.readContract({ address: feeTreasury, abi: feeTreasuryAbi, functionName: "plm" })) as Hex0x;
    console.log(`reusing factory ${factory} (feeTreasury ${feeTreasury}, plm ${plm})`);
  } else if (feeTreasury) {
    plm = (await pub.readContract({ address: feeTreasury, abi: feeTreasuryAbi, functionName: "plm" })) as Hex0x;
    console.log(`reusing FeeTreasury ${feeTreasury} (plm ${plm})`);
  } else {
    // ---- resolve PLM ----------------------------------------------------------
    plm = optionalAddress("PLM_ADDRESS");
    if (!plm) {
      if (isMainnet) throw new Error("unreachable: mainnet guard already enforced PLM_ADDRESS");
      banner([
        "TESTNET-ONLY: no PLM_ADDRESS supplied — deploying MockPLM from",
        "out/Mocks.sol/MockPLM.json (fixed 10,000,000e18 supply, real burn()).",
        "This token is WORTHLESS and must NEVER be treated as the real PLM.",
      ]);
      plm = await deployFromArtifact("Mocks.sol/MockPLM.json", [], "MockPLM (TESTNET-ONLY)");
      plmFreshlyDeployed = true;
    }

    // ---- burn semantics: probe, or honor the explicit operator override --------
    let burnViaDeadAddress: boolean;
    const styleOverride = process.env.PLM_BURN_STYLE;
    if (styleOverride) {
      if (styleOverride !== "burn" && styleOverride !== "dead") throw new Error(`PLM_BURN_STYLE must be "burn" or "dead", got "${styleOverride}"`);
      await verifyPlmBasics(pub, plm);
      burnViaDeadAddress = styleOverride === "dead";
      console.log(`[plm] burn semantics from PLM_BURN_STYLE=${styleOverride} (operator override) -> burnViaDeadAddress=${burnViaDeadAddress}`);
    } else {
      const verdict = await probeBurnSemantics(pub, plm, REPO_ROOT); // throws if inconclusive — never guesses
      burnViaDeadAddress = verdict.burnViaDeadAddress;
      console.log(`[plm] burn probe: ${verdict.detail}`);
      console.log(`[plm] -> burnViaDeadAddress=${burnViaDeadAddress}`);
    }

    // ---- treasury params (mainnet has NO defaults; enforced above) --------------
    let revenueWallet: Hex0x;
    let feeSetterAddr: Hex0x;
    if (isMainnet) {
      revenueWallet = requireAddress("REVENUE_WALLET", "immutable fee-revenue wallet (operator-supplied)");
      feeSetterAddr = requireAddress("FEE_SETTER", "bounded fee operator (operator-supplied)");
    } else {
      revenueWallet = optionalAddress("REVENUE_WALLET") ?? (account.address as Hex0x);
      feeSetterAddr = optionalAddress("FEE_SETTER") ?? (account.address as Hex0x);
      if (!process.env.REVENUE_WALLET || !process.env.FEE_SETTER) {
        banner([
          "TESTNET-ONLY defaults in use:",
          ...(!process.env.REVENUE_WALLET ? [`  REVENUE_WALLET -> deployer ${account.address}`] : []),
          ...(!process.env.FEE_SETTER ? [`  FEE_SETTER     -> deployer ${account.address}`] : []),
          "Mainnet REFUSES these defaults (operator-supplied only).",
        ]);
      }
    }
    const burnShareBps = Number(process.env.BURN_SHARE_BPS ?? 5000);
    if (!Number.isInteger(burnShareBps) || burnShareBps < 0 || burnShareBps > 10_000) throw new Error(`BURN_SHARE_BPS out of range: ${burnShareBps}`);

    feeTreasury = await deployFromArtifact(
      "FeeTreasury.sol/FeeTreasury.json",
      [revenueWallet, plm, feeSetterAddr, burnShareBps, burnViaDeadAddress],
      "FeeTreasury",
    );
    treasuryFreshlyDeployed = true;
    treasuryArgs = { revenueWallet, feeSetter: feeSetterAddr, burnShareBps, burnViaDeadAddress };
    console.log(
      `  FeeTreasury params: revenueWallet=${revenueWallet} plm=${plm} feeSetter=${feeSetterAddr} ` +
        `burnShareBps=${burnShareBps} burnViaDeadAddress=${burnViaDeadAddress}`,
    );
  }

  // Mainnet cross-check: when reusing a treasury/factory, the env vars must
  // MATCH the deployed immutables — a mismatch means the operator is deploying
  // against the wrong stack.
  if (isMainnet) {
    const [tPlm, tRevenue, tSetter] = await Promise.all([
      pub.readContract({ address: feeTreasury!, abi: feeTreasuryAbi, functionName: "plm" }),
      pub.readContract({ address: feeTreasury!, abi: feeTreasuryAbi, functionName: "revenueWallet" }),
      pub.readContract({ address: feeTreasury!, abi: feeTreasuryAbi, functionName: "feeSetter" }),
    ]);
    for (const [envKey, onchain] of [
      ["PLM_ADDRESS", tPlm],
      ["REVENUE_WALLET", tRevenue],
      ["FEE_SETTER", tSetter],
    ] as const) {
      const envVal = process.env[envKey]!;
      if (envVal.toLowerCase() !== (onchain as string).toLowerCase()) {
        throw new Error(`Cross-check FAILED: env ${envKey}=${envVal} but FeeTreasury ${feeTreasury} has ${onchain}.`);
      }
    }
    await verifyPlmBasics(pub, tPlm as Hex0x);
    console.log("[check] mainnet cross-check passed: env PLM/REVENUE_WALLET/FEE_SETTER match the treasury immutables");
  }

  // ---- 3. factory ------------------------------------------------------------
  let quote: Hex0x;
  let deployerAddrs: Hex0x[] = [];
  let factoryFreshlyDeployed = false;
  const deployerViewAbi = [
    { type: "function", name: "callDeployer", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
    { type: "function", name: "putDeployer", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  ] as const;
  let premiumFeeBps: number;
  let settlementFeeBps: number;
  let factoryFeeSetter: Hex0x;
  if (factory) {
    [quote, premiumFeeBps, settlementFeeBps, factoryFeeSetter] = (await Promise.all([
      pub.readContract({ address: factory, abi: plumeFactoryAbi, functionName: "quote" }),
      pub.readContract({ address: factory, abi: plumeFactoryAbi, functionName: "premiumFeeBps" }),
      pub.readContract({ address: factory, abi: plumeFactoryAbi, functionName: "settlementFeeBps" }),
      pub.readContract({ address: factory, abi: plumeFactoryAbi, functionName: "feeSetter" }),
    ])) as [Hex0x, number, number, Hex0x];
    deployerAddrs = [
      (await pub.readContract({ address: factory, abi: deployerViewAbi, functionName: "callDeployer" })) as Hex0x,
      (await pub.readContract({ address: factory, abi: deployerViewAbi, functionName: "putDeployer" })) as Hex0x,
    ];
    console.log(`reusing factory ${factory} (quote ${quote}, fees ${premiumFeeBps}/${settlementFeeBps} bps)`);
  } else {
    quote = requireAddress("QUOTE", "quote token (USDG or mock) for the new factory");
    premiumFeeBps = Number(process.env.PREMIUM_FEE_BPS ?? 100);
    settlementFeeBps = Number(process.env.SETTLEMENT_FEE_BPS ?? 300);
    if (!Number.isInteger(premiumFeeBps) || premiumFeeBps < 0 || premiumFeeBps > 500) {
      throw new Error(`PREMIUM_FEE_BPS out of range [0,500]: ${premiumFeeBps} (hard cap is immutable on-chain)`);
    }
    if (!Number.isInteger(settlementFeeBps) || settlementFeeBps < 0 || settlementFeeBps > 1000) {
      throw new Error(`SETTLEMENT_FEE_BPS out of range [0,1000]: ${settlementFeeBps} (hard cap is immutable on-chain)`);
    }
    factoryFeeSetter = treasuryArgs
      ? treasuryArgs.feeSetter
      : ((await pub.readContract({ address: feeTreasury!, abi: feeTreasuryAbi, functionName: "feeSetter" })) as Hex0x);
    factoryFreshlyDeployed = true;
    // Factory is thin (EIP-170 fix): market creation code lives in two
    // deployer contracts passed to the factory constructor.
    for (const rel of ["PlumeDeployers.sol/PlumeCallDeployer.json", "PlumeDeployers.sol/PlumePutDeployer.json"] as const) {
      deployerAddrs.push(await deployFromArtifact(rel, [], rel.split("/")[1]!.replace(".json", "")));
    }
    factory = await deployFromArtifact(
      "PlumeFactory.sol/PlumeFactory.json",
      [quote, deployerAddrs[0]!, deployerAddrs[1]!, feeTreasury!, factoryFeeSetter, premiumFeeBps, settlementFeeBps],
      "PlumeFactory",
    );
    console.log(`  factory fee params: treasury=${feeTreasury} feeSetter=${factoryFeeSetter} premium=${premiumFeeBps}bps settlement=${settlementFeeBps}bps`);
  }

  // ---- 4. market -------------------------------------------------------------
  const underlying = optionalAddress("UNDERLYING");
  const feed = optionalAddress("FEED");
  let market: { underlyingSymbol: string; underlying: Hex0x; feed: Hex0x; call: Hex0x; put: Hex0x; maxCollateral: string } | undefined;
  let maxCall = 0n;
  let maxPut = 0n;
  if (underlying && feed) {
    maxCall = BigInt(requireEnv("MAX_CALL_COLLATERAL"));
    maxPut = BigInt(requireEnv("MAX_PUT_COLLATERAL"));
    const symbol =
      process.env.UNDERLYING_SYMBOL ??
      (await pub.readContract({ address: underlying, abi: erc20Abi, functionName: "symbol" }));
    const { request, result } = await pub.simulateContract({
      address: factory,
      abi: plumeFactoryAbi,
      functionName: "deployMarket",
      args: [underlying, feed, maxCall, maxPut],
      account,
    });
    const hash = await wallet.writeContract(request);
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (rc.status !== "success") throw new Error(`deployMarket failed (${hash})`);
    const [call, put] = result as readonly [Hex0x, Hex0x];
    console.log(`market ${symbol}: call ${call} put ${put}`);
    market = {
      underlyingSymbol: symbol,
      underlying,
      feed,
      call,
      put,
      maxCollateral: `${maxCall} underlying / ${maxPut} quote`,
    };
  } else if (underlying || feed) {
    throw new Error("set BOTH UNDERLYING and FEED (or neither for factory-only deploy)");
  }

  // ---- 5. deployments/{chainId}.json (extended schema; merge, script-only) ----
  const depPath = resolve(REPO_ROOT, "deployments", `${chainId}.json`);
  interface Dep {
    chainId: number;
    quote: Hex0x;
    factory: Hex0x;
    plmToken: Hex0x;
    feeTreasury: Hex0x;
    markets: NonNullable<typeof market>[];
    deployBlock?: number;
  }
  const existing = readJsonFile<Dep | null>(depPath, null);
  const dep: Dep =
    existing && existing.factory === factory
      ? { ...existing, plmToken: plm!, feeTreasury: feeTreasury! }
      : { chainId, quote, factory, plmToken: plm!, feeTreasury: feeTreasury!, markets: [], deployBlock };
  if (market) {
    dep.markets = dep.markets.filter((m) => m.underlyingSymbol !== market.underlyingSymbol);
    dep.markets.push(market);
  }
  writeJsonAtomic(depPath, dep);
  console.log(`wrote ${depPath} (plmToken=${plm} feeTreasury=${feeTreasury})`);

  // ---- 6. Blockscout verification ---------------------------------------------
  if (process.env.SKIP_VERIFY === "1") {
    console.log("SKIP_VERIFY=1 — skipping Blockscout verification");
    return;
  }
  const jobs: VerifyJob[] = [];
  if (plmFreshlyDeployed) {
    jobs.push({ address: plm!, contract: "test/Mocks.sol:MockPLM", constructorArgs: "0x" });
  }
  if (treasuryFreshlyDeployed && treasuryArgs) {
    jobs.push({
      address: feeTreasury!,
      contract: "src/FeeTreasury.sol:FeeTreasury",
      constructorArgs: encodeAbiParameters(
        [{ type: "address" }, { type: "address" }, { type: "address" }, { type: "uint16" }, { type: "bool" }],
        [treasuryArgs.revenueWallet, plm!, treasuryArgs.feeSetter, treasuryArgs.burnShareBps, treasuryArgs.burnViaDeadAddress],
      ),
    });
  }
  if (factoryFreshlyDeployed) {
    jobs.push(
      { address: deployerAddrs[0]!, contract: "src/PlumeDeployers.sol:PlumeCallDeployer", constructorArgs: "0x" },
      { address: deployerAddrs[1]!, contract: "src/PlumeDeployers.sol:PlumePutDeployer", constructorArgs: "0x" },
      {
        address: factory,
        contract: "src/PlumeFactory.sol:PlumeFactory",
        constructorArgs: encodeAbiParameters(
          [
            { type: "address" },
            { type: "address" },
            { type: "address" },
            { type: "address" },
            { type: "address" },
            { type: "uint16" },
            { type: "uint16" },
          ],
          [quote, deployerAddrs[0]!, deployerAddrs[1]!, feeTreasury!, factoryFeeSetter!, premiumFeeBps, settlementFeeBps],
        ),
      },
    );
  }
  if (market) {
    // Markets embed the factory's fee immutables — encode what the factory
    // actually passed through, not env values.
    const marketArgs = (maxCollateral: bigint): Hex0x =>
      encodeAbiParameters(
        [
          { type: "address" },
          { type: "address" },
          { type: "address" },
          { type: "uint256" },
          { type: "address" },
          { type: "address" },
          { type: "uint16" },
          { type: "uint16" },
        ],
        [market.underlying, quote, market.feed, maxCollateral, feeTreasury!, factoryFeeSetter!, premiumFeeBps, settlementFeeBps],
      );
    jobs.push(
      { address: market.call, contract: "src/PlumeCall.sol:PlumeCall", constructorArgs: marketArgs(maxCall) },
      { address: market.put, contract: "src/PlumePut.sol:PlumePut", constructorArgs: marketArgs(maxPut) },
    );
    // seriesToken implementation is deployed by each market's constructor, no args
    const impl = (await pub.readContract({ address: market.call, abi: tokenImplAbi, functionName: "tokenImplementation" })) as Hex0x;
    jobs.push({ address: impl, contract: "src/PlumeSeriesToken.sol:PlumeSeriesToken", constructorArgs: "0x" });
  }
  blockscoutVerify(chainId, jobs);
}

main().catch((err) => {
  console.error("deploy-market fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});

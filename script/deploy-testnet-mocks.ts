/**
 * deploy-testnet-mocks.ts — testnet fixtures. MOCK-ONLY.
 *
 * =====================================================================
 *  MOCKS. TESTNET REHEARSAL ONLY. NEVER FOR MAINNET. NEVER "REAL".
 * =====================================================================
 * Robinhood testnet token/feed addresses are NOT published,
 * so the testnet environment runs against mocks deployed here:
 *   - MockToken "NVDA-mock" (18 decimals) — mintable by anyone
 *   - MockToken "USDG-mock" (6 decimals)  — mintable by anyone
 *   - MockFeed(8) with one initial round pushed (INITIAL_ANSWER)
 * All from test/Mocks.sol forge artifacts.
 *
 * Refuses chain 4663 unconditionally — there is no approval that makes mock
 * assets acceptable on mainnet.
 *
 * Env: DEPLOYER_PRIVATE_KEY (funded testnet key, H1), CHAIN_ID (46630 or a
 *      local anvil id via RPC_URL), RPC_URL optional, INITIAL_ANSWER optional
 *      (feed 8dp, default 20000000000 = $200), MINT_TO optional csv of
 *      addresses each minted 1,000 NVDA-mock + 1,000,000 USDG-mock.
 *
 * Prints the addresses to pass to deploy-market.ts as QUOTE/UNDERLYING/FEED.
 */
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createPublicClient, createWalletClient, http, type Abi, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chainById, robinhoodTestnet, type Hex0x } from "./lib/chains";
import { mockFeedAbi, mockTokenAbi } from "./lib/plume-abi";
import { loadArtifact } from "./lib/anvil";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`env ${name} required`);
  return v;
}

async function main(): Promise<void> {
  const chainId = Number(process.env.CHAIN_ID ?? 46630);
  if (chainId === 4663) {
    throw new Error("REFUSED: mock tokens/feeds must never touch mainnet (4663). No override exists.");
  }
  const chain = chainId === 46630 ? robinhoodTestnet : chainById(chainId);
  const rpcUrl = process.env.RPC_URL ?? chain.rpcUrls.default.http[0]!;
  const account = privateKeyToAccount(requireEnv("DEPLOYER_PRIVATE_KEY") as Hex0x);
  const pub = createPublicClient({ chain, transport: http(rpcUrl) }) as PublicClient;
  const wallet = createWalletClient({ chain, transport: http(rpcUrl), account });

  console.log("=".repeat(72));
  console.log(" MOCK DEPLOY — testnet rehearsal fixtures only. NEVER mainnet.");
  console.log("=".repeat(72));
  console.log(`deployer ${account.address} on chain ${chainId} (${rpcUrl})`);

  const tokenArt = loadArtifact(REPO_ROOT, "Mocks.sol/MockToken.json");
  const feedArt = loadArtifact(REPO_ROOT, "Mocks.sol/MockFeed.json");

  const deploy = async (abi: Abi, bytecode: Hex0x, args: readonly unknown[]): Promise<Hex0x> => {
    const hash = await wallet.deployContract({ abi, bytecode, args, account, chain });
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (rc.status !== "success" || !rc.contractAddress) throw new Error(`deploy failed (${hash})`);
    return rc.contractAddress as Hex0x;
  };

  const nvdaMock = await deploy(tokenArt.abi, tokenArt.bytecode, ["NVDA (MOCK — worthless)", "NVDA-mock", 18]);
  console.log(`MockToken NVDA-mock (18dp): ${nvdaMock}`);
  const usdgMock = await deploy(tokenArt.abi, tokenArt.bytecode, ["USDG (MOCK — worthless)", "USDG-mock", 6]);
  console.log(`MockToken USDG-mock (6dp):  ${usdgMock}`);
  const feedMock = await deploy(feedArt.abi, feedArt.bytecode, [8]);
  console.log(`MockFeed (8dp):             ${feedMock}`);

  const initialAnswer = BigInt(process.env.INITIAL_ANSWER ?? 20_000_000_000n); // $200.00000000
  {
    const { request } = await pub.simulateContract({
      address: feedMock,
      abi: mockFeedAbi,
      functionName: "pushRound",
      args: [initialAnswer],
      account,
    });
    const hash = await wallet.writeContract(request);
    await pub.waitForTransactionReceipt({ hash });
    console.log(`pushed initial round: answer ${initialAnswer} (8dp)`);
  }

  const mintTo = (process.env.MINT_TO ?? account.address).split(",").map((s) => s.trim() as Hex0x);
  for (const to of mintTo) {
    for (const [token, amount, label] of [
      [nvdaMock, 1000n * 10n ** 18n, "1,000 NVDA-mock"],
      [usdgMock, 1_000_000n * 10n ** 6n, "1,000,000 USDG-mock"],
    ] as const) {
      const { request } = await pub.simulateContract({
        address: token,
        abi: mockTokenAbi,
        functionName: "mint",
        args: [to, amount],
        account,
      });
      const hash = await wallet.writeContract(request);
      await pub.waitForTransactionReceipt({ hash });
      console.log(`minted ${label} to ${to}`);
    }
  }

  console.log("\nNext (testnet market):");
  console.log(
    `  CHAIN_ID=${chainId} QUOTE=${usdgMock} UNDERLYING=${nvdaMock} FEED=${feedMock} \\\n` +
      `  UNDERLYING_SYMBOL=NVDA-mock MAX_CALL_COLLATERAL=25000000000000000000 MAX_PUT_COLLATERAL=5000000000 \\\n` +
      `  DEPLOYER_PRIVATE_KEY=... npm run deploy-market`,
  );
  console.log("Remember: the poller/keeper need rounds — push them with MockFeed.pushRound during rehearsals.");
}

main().catch((err) => {
  console.error("deploy-testnet-mocks fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});

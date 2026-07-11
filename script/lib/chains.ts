/**
 * Robinhood Chain definitions + documented addresses.
 *
 * Address provenance (NEVER guess addresses):
 *  - Mainnet token addresses: https://docs.robinhood.com/chain/contracts.
 *  - Mainnet Chainlink feed addresses: Chainlink reference data directory for
 *    Robinhood Chain Mainnet —
 *    https://reference-data-directory.vercel.app/feeds-robinhood-mainnet.json
 *    (the dataset behind https://docs.chain.link/data-feeds/price-feeds/addresses?network=robinhood,
 *    which https://docs.robinhood.com/chain/oracles-and-price-feeds names as source of truth).
 *  - TESTNET feed + token addresses: NOT PUBLISHED anywhere as of 2026-07-08
 *    (Chainlink lists no Robinhood testnet network; docs.robinhood.com lists
 *    mainnet token addresses only). All testnet addresses are
 *    therefore env-var placeholders — scripts refuse to run without them
 *    rather than guess.
 */
import { defineChain, type Chain } from "viem";

export const robinhoodMainnet: Chain = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.mainnet.chain.robinhood.com"] } },
  blockExplorers: {
    default: { name: "Blockscout", url: "https://robinhoodchain.blockscout.com" },
  },
});

export const robinhoodTestnet: Chain = defineChain({
  id: 46630,
  name: "Robinhood Chain Testnet",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.testnet.chain.robinhood.com"] } },
  blockExplorers: {
    default: { name: "Blockscout", url: "https://explorer.testnet.chain.robinhood.com" },
  },
  testnet: true,
});

/** Local anvil (plain or fork) for rehearsals only — never a deploy target. */
export const localAnvil: Chain = defineChain({
  id: 31337,
  name: "Local Anvil",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
  testnet: true,
});

export function chainById(chainId: number): Chain {
  if (chainId === 4663) return robinhoodMainnet;
  if (chainId === 46630) return robinhoodTestnet;
  if (chainId === 31337) return localAnvil;
  throw new Error(`Unknown chainId ${chainId} (expected 4663, 46630, or 31337 for local rehearsal)`);
}

/** Blockscout API roots (contract verification + reads). */
export const BLOCKSCOUT_API: Record<number, string> = {
  4663: "https://robinhoodchain.blockscout.com/api",
  46630: "https://explorer.testnet.chain.robinhood.com/api",
};

/** Documented MAINNET addresses (provenance in header comment). */
export const MAINNET = {
  tokens: {
    NVDA: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC",
    TSLA: "0x322F0929c4625eD5bAd873c95208D54E1c003b2d",
    SPY: "0x117cc2133c37B721F49dE2A7a74833232B3B4C0C",
    AAPL: "0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9",
    USDG: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  },
  /** Chainlink feed PROXY addresses (RDD feeds-robinhood-mainnet.json, fetched 2026-07-08). */
  feeds: {
    NVDA: "0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15", // "RHNVDA / USD", 8 dec
    TSLA: "0x4A1166a659A55625345e9515b32adECea5547C38",
    SPY: "0x319724394D3A0e3669269846abE664Cd621f9f6A",
    AAPL: "0x6B22A786bAa607d76728168703a39Ea9C99f2cD0",
    USDG: "0x61B7e5650328764B076A108EFF5fa7282a1B9aD2", // "USDG / USD"
    ETH: "0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9",
  },
} as const;

export type Hex0x = `0x${string}`;

export function requireAddress(envVar: string, purpose: string): Hex0x {
  const v = process.env[envVar];
  if (!v || !/^0x[0-9a-fA-F]{40}$/.test(v)) {
    throw new Error(
      `Missing/invalid env ${envVar} (${purpose}). ` +
        `Testnet addresses are not published in docs — set the env var explicitly; never guess.`,
    );
  }
  return v as Hex0x;
}

export function optionalAddress(envVar: string): Hex0x | undefined {
  const v = process.env[envVar];
  if (!v) return undefined;
  if (!/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`Invalid address in env ${envVar}: ${v}`);
  return v as Hex0x;
}

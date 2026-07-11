/**
 * Anvil fork helpers for the e2e cycle: spawn/teardown, cheat RPCs
 * (setBalance, increaseTime, setStorageAt, impersonation), forge artifact
 * loading, and a deal-style ERC-20 balance writer with a slot finder.
 *
 * The slot finder is the primary token-funding path on forks (deterministic;
 * no dependence on which whale happens to be liquid today). Impersonated
 * whale-steal is available as a fallback via `stealFrom` — whale addresses
 * must come from Blockscout top-holders and be passed in explicitly; nothing
 * is hardcoded here.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  http,
  keccak256,
  numberToHex,
  pad,
  toHex,
  type Abi,
  type PublicClient,
  type TestClient,
  type WalletClient,
  type Chain,
  type Account,
} from "viem";
import { erc20Abi } from "./plume-abi";
import type { Hex0x } from "./chains";

export interface ForgeArtifact {
  abi: Abi;
  bytecode: Hex0x;
}

/** Load abi + creation bytecode from a forge `out/` artifact. */
export function loadArtifact(repoRoot: string, relPath: string): ForgeArtifact {
  const raw = JSON.parse(readFileSync(resolve(repoRoot, "out", relPath), "utf8")) as {
    abi: Abi;
    bytecode: { object: string };
  };
  return { abi: raw.abi, bytecode: raw.bytecode.object as Hex0x };
}

export interface AnvilHandle {
  proc: ChildProcess | null; // null when attaching to an already-running node
  rpcUrl: string;
  stop(): void;
}

/**
 * Spawn `anvil --fork-url <url>` and wait for it to answer.
 *
 * `--disable-code-size-limit` keeps local fork runs permissive for oversized
 * test fixtures; production deploys enforce EIP-170 (regression-tested in
 * test/Factory.t.sol).
 */
export async function spawnAnvilFork(forkUrl: string, port: number): Promise<AnvilHandle> {
  const proc = spawn("anvil", ["--fork-url", forkUrl, "--port", String(port), "--silent", "--disable-code-size-limit"], {
    stdio: ["ignore", "inherit", "inherit"],
    env: process.env,
  });
  const rpcUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
      });
      if (res.ok) break;
    } catch {
      /* not up yet */
    }
    if (proc.exitCode !== null) throw new Error(`anvil exited early (code ${proc.exitCode}) — does the RPC support forking?`);
    if (Date.now() > deadline) {
      proc.kill();
      throw new Error("anvil did not come up within 60s");
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return {
    proc,
    rpcUrl,
    stop() {
      proc.kill();
    },
  };
}

export interface Clients {
  pub: PublicClient;
  test: TestClient;
  wallet(account: Account): WalletClient;
}

export function makeClients(rpcUrl: string, chain: Chain): Clients {
  const transport = http(rpcUrl);
  return {
    pub: createPublicClient({ chain, transport }) as PublicClient,
    test: createTestClient({ chain, mode: "anvil", transport }),
    wallet: (account: Account) => createWalletClient({ chain, transport, account }),
  };
}

// --------------------------------------------------------------- deal (slot finder)

/** solidity mapping slot: keccak256(abi.encode(key, baseSlot)) */
export function mappingSlot(holder: Hex0x, base: bigint): Hex0x {
  return keccak256(
    encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [holder, base]),
  );
}

/** vyper mapping slot: keccak256(abi.encode(baseSlot, key)) */
export function mappingSlotVyper(holder: Hex0x, base: bigint): Hex0x {
  return keccak256(
    encodeAbiParameters([{ type: "uint256" }, { type: "address" }], [base, holder]),
  );
}

/**
 * ERC-7201 namespaced bases worth probing in addition to plain slots 0..N.
 * Robinhood's Stock keeps OZ ERC20Upgradeable storage at
 * erc7201("openzeppelin.storage.ERC20") — balances mapping is member 0.
 * Provenance: verified src/Stock.sol on Blockscout (see validation/feed-report.md §d).
 */
export const NAMESPACED_BASES: bigint[] = [
  BigInt("0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00"), // openzeppelin.storage.ERC20
];

/**
 * Find the balanceOf storage slot for `token` by probing candidate slots with
 * anvil_setStorageAt and reading balanceOf back. Non-matching probes are
 * restored. Returns a function computing the slot for any holder.
 */
export async function findBalanceSlot(
  c: Clients,
  token: Hex0x,
  probeHolder: Hex0x,
): Promise<(holder: Hex0x) => Hex0x> {
  const probeValue = 0xdeadbeefcafebaben;
  const candidates: Array<{ base: bigint; vyper: boolean }> = [];
  for (let i = 0n; i <= 64n; i++) candidates.push({ base: i, vyper: false }, { base: i, vyper: true });
  for (const base of NAMESPACED_BASES) candidates.push({ base, vyper: false });

  for (const cand of candidates) {
    const slot = cand.vyper ? mappingSlotVyper(probeHolder, cand.base) : mappingSlot(probeHolder, cand.base);
    const before = await c.pub.getStorageAt({ address: token, slot });
    await c.test.setStorageAt({ address: token, index: slot, value: pad(toHex(probeValue)) });
    let hit = false;
    try {
      const bal = await c.pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [probeHolder] });
      hit = bal === BigInt(probeValue);
    } catch {
      hit = false;
    }
    // restore either way; the caller sets the real balance explicitly
    await c.test.setStorageAt({ address: token, index: slot, value: (before ?? pad("0x0")) as Hex0x });
    if (hit) {
      return (holder: Hex0x) => (cand.vyper ? mappingSlotVyper(holder, cand.base) : mappingSlot(holder, cand.base));
    }
  }
  throw new Error(
    `deal: could not locate balanceOf slot for ${token} (probed slots 0..64 both layouts + ERC-7201 bases). ` +
      `Fall back to whale impersonation: pick a top holder on Blockscout and pass it via stealFrom().`,
  );
}

/** Set `holder`'s token balance to `amount` (deal-style storage write). */
export async function deal(
  c: Clients,
  token: Hex0x,
  slotFor: (holder: Hex0x) => Hex0x,
  holder: Hex0x,
  amount: bigint,
): Promise<void> {
  await c.test.setStorageAt({ address: token, index: slotFor(holder), value: pad(numberToHex(amount)) });
  const bal = await c.pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [holder] });
  if (bal !== amount) throw new Error(`deal: wrote slot but balanceOf(${holder})=${bal} != ${amount}`);
}

/**
 * Fallback funding path: impersonate `whale` and transfer `amount` to `to`.
 * `whale` MUST be sourced from Blockscout top-holders by the caller — never
 * hardcoded (addresses are facts we do not guess).
 */
export async function stealFrom(
  c: Clients,
  chain: Chain,
  token: Hex0x,
  whale: Hex0x,
  to: Hex0x,
  amount: bigint,
): Promise<void> {
  await c.test.impersonateAccount({ address: whale });
  await c.test.setBalance({ address: whale, value: 10n ** 18n });
  const wallet = createWalletClient({ chain, transport: http(c.pub.transport.url as string) });
  const hash = await wallet.writeContract({
    address: token,
    abi: erc20Abi,
    functionName: "transfer",
    args: [to, amount],
    account: whale,
    chain,
  });
  await c.pub.waitForTransactionReceipt({ hash });
  await c.test.stopImpersonatingAccount({ address: whale });
}

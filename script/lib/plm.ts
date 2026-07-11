/**
 * PLM token verification + burn-semantics probe.
 *
 * The FeeTreasury constructor needs `burnViaDeadAddress` set CORRECTLY at
 * deploy time: false only if the operator-supplied PLM token exposes a
 * `burn(uint256)` that really decrements totalSupply; true means the treasury
 * burns by transferring to 0x…dEaD instead. Getting this wrong on mainnet
 * would make buybackAndBurn revert (missing selector) or silently misreport
 * supply, so we PROVE the semantics before deploying — via eth_call
 * simulation, zero transactions:
 *
 * HOW THE DECISION IS MADE:
 *   1. sanity: totalSupply() > 0 and decimals() == 18, else hard error;
 *   2. locate the balanceOf storage slot by probing candidate layouts
 *      (solidity keccak(key,base) / vyper keccak(base,key) for base 0..64,
 *      plus known ERC-7201 namespaces) — each probe is an eth_call of
 *      balanceOf(scratch) under a stateDiff override; nothing is written;
 *   3. inject script/BurnProbe.sol's RUNTIME bytecode at a scratch address
 *      (code override) and give that address `amount` PLM (stateDiff
 *      override on the slot found in step 2), then eth_call
 *      probe(plm, amount), which inside ONE simulated context records
 *      totalSupply/balance before, calls burn(amount), records after;
 *   4. decide:
 *        burn call succeeded AND totalSupply dropped by exactly `amount`
 *        AND the caller balance dropped by exactly `amount`
 *          -> burnViaDeadAddress = false (real supply-decrementing burn);
 *        anything else (selector missing, revert, supply unchanged — e.g.
 *        a "burn" that just moves tokens — or partial accounting)
 *          -> burnViaDeadAddress = true (dead-address burn; supply tracking
 *             via the 0x…dEaD balance);
 *   5. if the probe is INCONCLUSIVE (slot not found, or the RPC rejects
 *      state overrides), we THROW rather than guess. The operator then decides
 *      and passes PLM_BURN_STYLE=burn|dead explicitly (deploy-market.ts
 *      honors the env override and records that provenance in the logs).
 */
import type { PublicClient } from "viem";
import { decodeFunctionResult, encodeFunctionData, getAddress, numberToHex, pad, parseAbi } from "viem";
import { loadArtifact, mappingSlot, mappingSlotVyper, NAMESPACED_BASES } from "./anvil";
import { erc20Abi } from "./plume-abi";
import type { Hex0x } from "./chains";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const probeAbi = parseAbi([
  "function probe(address plm, uint256 amount) returns (bool burnOk, uint256 tsBefore, uint256 tsAfter, uint256 balBefore, uint256 balAfter)",
]);

/** Scratch address that receives the BurnProbe code override in eth_call. */
const SCRATCH: Hex0x = getAddress("0xf0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0");

export interface PlmFacts {
  decimals: number;
  totalSupply: bigint;
}

/** Hard sanity checks on the PLM address (mainnet: operator-supplied). */
export async function verifyPlmBasics(pub: PublicClient, plm: Hex0x): Promise<PlmFacts> {
  const [decimals, totalSupply] = await Promise.all([
    pub.readContract({ address: plm, abi: erc20Abi, functionName: "decimals" }),
    pub.readContract({ address: plm, abi: erc20Abi, functionName: "totalSupply" }),
  ]);
  if (Number(decimals) !== 18) throw new Error(`PLM ${plm}: decimals()==${decimals}, expected 18 — wrong token?`);
  if (totalSupply === 0n) throw new Error(`PLM ${plm}: totalSupply()==0 — not a live fixed-supply token`);
  return { decimals: Number(decimals), totalSupply };
}

/** Runtime (deployed) bytecode of script/BurnProbe.sol — never broadcast. */
function probeRuntime(repoRoot: string): Hex0x {
  const raw = JSON.parse(
    readFileSync(resolve(repoRoot, "out", "BurnProbe.sol", "BurnProbe.json"), "utf8"),
  ) as { deployedBytecode?: { object?: string } };
  const code = raw.deployedBytecode?.object;
  if (!code || code === "0x") throw new Error("out/BurnProbe.sol/BurnProbe.json missing — run: forge build");
  return code as Hex0x;
}

/**
 * Locate the balanceOf slot via eth_call stateDiff overrides (read-only).
 * Same layout candidates as the anvil slot finder, but nothing is written.
 */
async function findBalanceSlotViaCall(
  pub: PublicClient,
  token: Hex0x,
): Promise<((holder: Hex0x) => Hex0x) | undefined> {
  const probeValue = 0xdeadbeefcafebaben;
  const candidates: Array<{ base: bigint; vyper: boolean }> = [];
  for (let i = 0n; i <= 64n; i++) candidates.push({ base: i, vyper: false }, { base: i, vyper: true });
  for (const base of NAMESPACED_BASES) candidates.push({ base, vyper: false });

  const data = encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [SCRATCH] });
  for (const cand of candidates) {
    const slot = cand.vyper ? mappingSlotVyper(SCRATCH, cand.base) : mappingSlot(SCRATCH, cand.base);
    try {
      const res = await pub.call({
        to: token,
        data,
        stateOverride: [{ address: token, stateDiff: [{ slot, value: pad(numberToHex(probeValue), { size: 32 }) }] }],
      });
      const bal = decodeFunctionResult({ abi: erc20Abi, functionName: "balanceOf", data: res.data ?? "0x" });
      if (bal === BigInt(probeValue)) {
        return (holder: Hex0x) => (cand.vyper ? mappingSlotVyper(holder, cand.base) : mappingSlot(holder, cand.base));
      }
    } catch (err) {
      // An RPC that rejects state overrides fails on the FIRST candidate the
      // same way every time — bail out and let the caller demand PLM_BURN_STYLE.
      const msg = err instanceof Error ? err.message : String(err);
      if (/state override|stateOverride|not supported|Method not found/i.test(msg)) return undefined;
      // otherwise: this candidate just didn't decode — keep scanning
    }
  }
  return undefined;
}

export interface BurnProbeVerdict {
  burnViaDeadAddress: boolean;
  detail: string;
}

/**
 * Probe burn(uint256) semantics via eth_call simulation (see module header
 * for the full decision rule). Throws when inconclusive — never guesses.
 */
export async function probeBurnSemantics(pub: PublicClient, plm: Hex0x, repoRoot: string): Promise<BurnProbeVerdict> {
  const { totalSupply } = await verifyPlmBasics(pub, plm);
  const amount = totalSupply < 10n ** 18n ? totalSupply : 10n ** 18n;

  const slotFor = await findBalanceSlotViaCall(pub, plm);
  if (!slotFor) {
    throw new Error(
      `PLM burn probe INCONCLUSIVE for ${plm}: could not locate the balanceOf storage slot via eth_call ` +
        `state overrides (unusual layout, or the RPC rejects overrides). NOT guessing — the operator must verify ` +
        `burn(uint256) on Blockscout and set PLM_BURN_STYLE=burn (decrements totalSupply) or PLM_BURN_STYLE=dead.`,
    );
  }

  const res = await pub.call({
    to: SCRATCH,
    data: encodeFunctionData({ abi: probeAbi, functionName: "probe", args: [plm, amount] }),
    stateOverride: [
      { address: SCRATCH, code: probeRuntime(repoRoot) },
      { address: plm, stateDiff: [{ slot: slotFor(SCRATCH), value: pad(numberToHex(amount), { size: 32 }) }] },
    ],
  });
  if (!res.data || res.data === "0x") {
    throw new Error(`PLM burn probe INCONCLUSIVE for ${plm}: probe eth_call returned no data. Set PLM_BURN_STYLE=burn|dead.`);
  }
  const [burnOk, tsBefore, tsAfter, balBefore, balAfter] = decodeFunctionResult({
    abi: probeAbi,
    functionName: "probe",
    data: res.data,
  });

  if (burnOk && tsAfter === tsBefore - amount && balAfter === balBefore - amount) {
    return {
      burnViaDeadAddress: false,
      detail: `burn(${amount}) succeeded; totalSupply ${tsBefore} -> ${tsAfter} (-${amount}); caller balance decremented — real supply-decrementing burn`,
    };
  }
  const why = !burnOk
    ? "burn(uint256) reverted or selector missing"
    : tsAfter !== tsBefore - amount
      ? `burn succeeded but totalSupply ${tsBefore} -> ${tsAfter} (expected -${amount})`
      : `burn succeeded but caller balance ${balBefore} -> ${balAfter} (expected -${amount})`;
  return { burnViaDeadAddress: true, detail: `${why} — falling back to 0x…dEaD transfer burns (supply tracking via dead-address balance)` };
}

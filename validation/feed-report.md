# Feed & asset due-diligence — Robinhood Chain mainnet (chainId 4663)

Date: 2026-07-08. All on-chain claims verified by read-only `eth_call` against
`https://rpc.mainnet.chain.robinhood.com`. Source/verification claims cite the Blockscout API. Anything not
directly verified is marked **UNVERIFIED**.

Empirical freshness record: `validation/feed-log.json` (10-min poller,
`script/validate-feed.ts`, running against this mainnet feed since
2026-07-08 — feeds the 48h staleness assessment; see §6 below).

---

## (a) NVDA/USD feed is a Chainlink EACAggregatorProxy — CONFIRMED

Proxy `0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15`:

| call | result |
|---|---|
| `phaseId()` | `1` |
| `aggregator()` | `0xC9d16E4f2569b9E3ea0468fD85844953713DC2a2` |
| `phaseAggregators(1)` | same address — consistent |
| `decimals()` | `8` |
| `description()` | `"RHNVDA / USD"` |
| `version()` | `6` |
| `owner()` | `0xeE27D5Ae494300902D90454e8630A3F1C68c9C52` (can re-point the proxy to a new aggregator — standard Chainlink proxy power) |

Blockscout confirms the verified contract name is **`EACAggregatorProxy`**
(fully verified, solc 0.6.6):
`https://robinhoodchain.blockscout.com/api/v2/smart-contracts/0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15`

The underlying aggregator `0xC9d16E4f2569b9E3ea0468fD85844953713DC2a2` is a
**`DualAggregator`** (`typeAndVersion()` = `"DualAggregator 1.0.0"`; Blockscout
verified name `DualAggregator`, solc 0.8.24). This is Chainlink's SVR-era dual
aggregator — the RDD entry (path `robinhood-nvda-usd-shared-svr`) also lists a
`secondaryProxyAddress` `0xCF169363636D73dbBf77733629CB38919d14232d`. Plume
binds only to the primary proxy above. `latestRound()` = 241 at check time;
proxy roundIds are `(1 << 64) | aggregatorRound` — phase math in
`script/lib/feed.ts` applies.

## (b) Aggregator min/max clamps — wide-open sentinels, LUNA mode effectively absent

`eth_call` on aggregator `0xC9d16E4f...DC2a2`:

- `minAnswer()` = `1`
- `maxAnswer()` = `95780971304118053647396689196894323976171195136475135` = **2^176 − 1**
  (matches RDD `maxSubmissionValue`).

Implication: unlike the clamped feeds that caused the LUNA/Venus incident
(e.g. minAnswer 0.10), this feed can print any value from 1e-8 USD up to an
absurd ceiling. There is **no meaningful clamp floor to lie to us during a
crash**: a true price collapse prints (nearly) true values instead of pinning
at a floor. Residual notes:
- A print of exactly `minAnswer = 1` (0.00000001 USD) is possible in a
  catastrophic delisting; puts would then pay ~full strike — which is the
  economically correct outcome, and put collateral fully covers it by
  construction.
- `answer <= 0` is impossible via the clamp (min 1 > 0), and the contracts
  additionally reject `answer <= 0` in every pricing path (defense in depth).

## (c) Sequencer-uptime feed on Robinhood Chain — **NO**

- Chainlink reference-data dataset for this chain
  (`https://reference-data-directory.vercel.app/feeds-robinhood-mainnet.json`,
  fetched 2026-07-08): 55 feeds, **zero** entries matching
  sequencer/uptime/L2-type.
- `https://docs.chain.link/data-feeds/l2-sequencer-feeds` (fetched 2026-07-08)
  lists 11 networks with sequencer uptime feeds (Arbitrum, Base, Celo, Mantle,
  MegaETH, Metis, OP, Scroll, Soneium, X Layer, zkSync) — **Robinhood Chain is
  not among them**.

Consequence: **the protocol does NOT add a sequencer grace gate** — there is no feed
to gate on. Residual risk to disclose: if the chain's sequencer halts, feed
updates stop too; the existing staleness checks (30-min exercise freshness,
round-bound settlement, 24h worthless-fallback grace) are the only mitigations.
Revisit if Chainlink publishes an uptime feed for this chain.

## (d) Token admin powers (Blockscout verified source + live reads)

### NVDA `0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC`

**Proxy:** `BeaconProxy` (EIP-1967 beacon) → implementation **`Stock`** at
`0xb35490d6f9163DE4F80d88dc75c3516eb64C5aE2` (Blockscout-verified, solc
0.8.33). **Upgradeable** via the beacon (`BEACON_UPGRADER_ROLE` exists in
`src/Roles.sol`); a beacon upgrade swaps the logic for *every* stock token at
once.

Verified from `src/Stock.sol` + `src/Roles.sol` + `src/AccessControlled.sol`
(all in the Blockscout verified bundle):

- **Roles live in an external registry** — `ACCESS_CONTROLLED_REGISTRY()` =
  `0xe10b6f6B275de231345c20D14Ab812db62151b00` (`IAccessControlsRegistry`,
  which is itself pausable and holds the role assignments).
- **Pause**: `pause()/unpause()` (`TOKEN_PAUSER_ROLE`), plus a **global
  registry pause** — `paused()` = tokenPaused **OR** registry.paused().
  `transfer/transferFrom/approve/permit/mint/burn` all `onlyNotPaused`.
  Live: `paused()` = false, `tokenPaused()` = false.
- **Blocklist**: registry `isBlocked(account)`; `blockAccounts(address[])` /
  `unblockAccounts` on the registry. transfer/transferFrom/approve/permit
  check `onlyNotBlocked` on from, to AND msg.sender. **Blocking the Plume
  market address freezes all NVDA collateral in it.** No allowlist — it is a
  blocklist model (transfers permitted by default).
- **Wipe**: `adminBurn(address,uint256)` (`ADMIN_BURNER_ROLE`) burns from ANY
  address **without pause or blocklist precondition** — outright confiscation
  power, exercisable against the market contract directly.
- **Mint/redemption**: `mint` (`MINTER_ROLE`), `burn(from,…)` (`BURNER_ROLE`).
- **Corporate actions**: `updateMultiplier(newMultiplier[, effectiveAt])`
  (`MULTIPLIER_UPDATER_ROLE`) — the interface our guard reads.
- **Metadata**: `setMetadata` can rename the token (`METADATA_UPDATER_ROLE`).
- **Oracle pause**: `pauseOracle()` (`ORACLE_PAUSER_ROLE`, `OraclePausable`) —
  live `oraclePaused()` = false. (Affects the token's scaled-balance oracle
  surface, not the Chainlink price feed.)
- **UNVERIFIED**: which EOAs/multisigs hold these roles (registry role
  membership not enumerated), beacon address and its owner. The powers above
  are verified from source; the holders are presumed Robinhood-controlled.

Live interface reads: `decimals()` = **18**, `symbol()` = `"NVDA"`,
`name()` = `"NVIDIA • Robinhood Token"`, `totalSupply()` ≈ 5454.737e18.

### USDG `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`

**Proxy:** `ERC1967Proxy` (UUPS) → implementation **`USDG`** at
`0x68184C449E1a8f34fA18d289737129FD27B66f8F` (Blockscout fully verified, solc
0.8.29; Paxos `PaxosTokenClaimableRewards` lineage). **Upgradeable**:
`_authorizeUpgrade` restricted to `DEFAULT_ADMIN_ROLE`.

Verified from `contracts/PaxosTokenV2.sol` / `contracts/facets/TokenAdminFacet.sol`
in the verified bundle:

- **Pause**: `pause()/unpause()` (`PAUSE_ROLE`); `transfer/transferFrom/
  approve/...` are `whenNotPaused`. Live: `paused()` = false.
- **Freeze**: `freeze/unfreeze/freezeBatch` (`ASSET_PROTECTION_ROLE`) — frozen
  addresses cannot move funds. Live: `isFrozen(0x…01)` = false (function
  exists and answers).
- **Wipe**: `wipeFrozenAddress(addr)` (`ASSET_PROTECTION_ROLE`) — burns the
  entire balance of a frozen address. Freeze + wipe of the Plume put market
  would confiscate all USDG collateral.
- **Supply**: mint/burn via a separate `SupplyControl` contract — live
  `supplyControl()` = `0xdf5FfF9cb88B3cAb50572FAE73E2EB08599D25D4`
  (`SUPPLY_CONTROLLER_ROLE` / `SUPPLY_CONTROLLER_MANAGER_ROLE`).
- **`reclaimToken()`** (`DEFAULT_ADMIN_ROLE`) sweeps any USDG held by the
  token contract itself (not other holders).
- **UNVERIFIED**: role holders (presumed Paxos-controlled multisigs).
- Live: `decimals()` = **6** (≠ NVDA's 18 — put collateral math must use 6),
  `symbol()` = `"USDG"`.

**Disclosure consequence:** Plume's own contracts have no admin powers,
but BOTH collateral assets are pausable, blocklistable/freezable, wipeable and
upgradeable by their issuers, including against Plume's own market addresses.
"Fully collateralized" is conditional on issuer non-action. This section is
the source of record for the README/risk-strip language and H3 legal scope.

## (e) Corporate-action interface on NVDA — CONFIRMED

`eth_call` on `0xd0601CE...9EEC` (2026-07-08):

- `uiMultiplier()` = `1000000000000000000` (1e18)
- `newUIMultiplier()` = `1000000000000000000` (1e18)
- `effectiveAt()` = `0`

All three exist and answer; no corporate action currently scheduled
(pending == current, effectiveAt 0). Matches the `IScaledUIAmount` interface
the guard in `PlumeMarket._checkNoScheduledCorporateAction` consumes, and the
verified `ERC20ScaledUIUpgradeable` source (multiplier changes come via
`updateMultiplier(newMultiplier, effectiveAt)`).

## (f) Feed heartbeat/deviation parameters (Chainlink RDD)

From `feeds-robinhood-mainnet.json` entry for proxy `0x379EC4f7...9F15`
("Robinhood NVDA / USD"):

- **heartbeat: 86400 s (24 h)** — off-hours, the feed may legally go a full
  day between updates.
- **deviation threshold: 0.5%**
- `marketHours: "us_equities_24/5"` — updates Mon–Fri around the clock, no
  weekend prints expected.
- decimals 8; feedCategory "custom"; product `NVDA/USD-RefPrice-DF-Robinhood-001`.

Observed live (poller, 2026-07-08 evening): `updatedAt` age reached ~85 min
during quiet after-hours trading — consistent with 0.5%-deviation gating, and
already >30 min, i.e. **the exercise fresh-price path (≤30 min) will be
intermittently unavailable outside active trading**, exactly as the protocol documents.
Consequences (interim staleness policy stands): expiries must land in verified-fresh
windows; the 24h heartbeat means `settleWorthlessFallback`'s 24h grace is
exactly one heartbeat — keeper alerting at grace−2h is mandatory.
`validation/feed-log.json` continues to accumulate the empirical record for
the 48h staleness assessment.

Full-history walk (script/feed-history.ts, 2026-07-08): the feed's ENTIRE
round history is **241 rounds, first round 2026-06-22 00:00:43 UTC** — the
feed is ~2.5 weeks old, averaging ~14 rounds/day (consistent with
0.5%-deviation triggering during 24/5 hours). Cached at
`validation/feed-history/NVDA.json`; also the realized-vol input for the
quote engine. Note: with so short a live track record, the 48h
staleness watch is the minimum bar, not a formality.

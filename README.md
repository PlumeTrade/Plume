# Plume

**Options on tokenized stocks. Fully collateralized. Settled on-chain.**

Plume is an options market for tokenized equities on Robinhood Chain. Holders
of tokenized stock generate weekly income by writing covered calls against
assets they already own. Traders gain defined-risk exposure to a stock's
upside or downside for a fraction of its price, with maximum loss fixed at
the time of purchase. Positions are American-style: holders may exercise at
any time before expiry at the live oracle price, with no counterparty
required.

The system is built on a single structural guarantee: **no option can exist
without full collateral already locked.** Every call is backed by a locked
stock token; every put by the full strike value in stablecoins — before the
option can be created. There are no margin calls, no liquidations, and no
scenario in which any participant owes more than they deposited. This is not
an operational policy; it is a mathematical property of the payoff design,
and it is independently verifiable in the contracts published in this
repository.

## The collateral invariant

**Calls.** Writing one call locks exactly one token of the underlying. The
payoff at any settlement price `S` above strike `K` is:

```
payout per option = (S − K) / S        [in units of the underlying token]
```

As `S` increases without bound, this expression approaches — but never
reaches — 1. At any finite price, the payout per option remains strictly
below the one token locked against it. A single locked token is sufficient
at every price, permanently.

**Puts.** Writing one put locks the full strike value in quote currency. The
payoff at any `S` below strike is:

```
payout per option = min(K, max(0, K − S))    [in units of quote currency]
```

The `min(K, …)` bound is the proof expressed in the formula itself: even at
`S = 0`, the payout equals exactly what was locked. No settlement price,
including zero, can create an obligation exceeding the writer's deposit.

Because the invariant holds at every price at every moment — not only at
expiry — American-style exercise is sound by construction. Protocols that
verify solvency periodically require liquidation machinery to cover the
intervals between checks; Plume's design has no such intervals.

## Architecture

- **Positions are standard ERC-20 tokens** (e.g. `NVDA-C160-0717`), minted on
  purchase and burned on exercise, redemption, or close. They are held,
  transferred, and traded like any other token, independent of Plume's own
  interfaces.
- **Exercise is available at any time** before expiry at the current oracle
  price, subject to a 30-minute freshness requirement — a stale feed defers
  the transaction; it never extinguishes the right. Assignment is distributed
  **pro-rata across all writers** of a series through a cumulative index: no
  on-chain iteration, no ordering preference, constant gas regardless of
  writer count. Premiums already received by writers are never affected by
  assignment.
- **Expiry settlement is round-bound**: a series settles at the *earliest*
  oracle update at or after expiry — a fixed point in the oracle's published
  history, identical regardless of who initiates settlement or when. The
  caller supplies the round; the contract verifies it or reverts. This
  removes settlement timing as a vector entirely, and it is why the
  settlement bot is an operational convenience rather than a trust
  assumption: any holder can settle a series correctly themselves.
- **Collateral accounting is strictly per-writer** — never pooled. No
  writer's solvency depends on any other writer's behavior.
- **Zero and negative oracle prints are rejected in every pricing path.** A
  malfunctioning feed cannot be mistaken for a market event.
- **The market contracts carry no administrative keys.** No function can
  pause, freeze, or override a settlement; no function can set or influence a
  price. Every state-changing action is either permissionless or restricted
  to the position's own holder.

## Fee structure

Plume charges two fees. Both are disclosed before any transaction is
confirmed, and both are value-splits of transfers that occur regardless —
the collateral accounting is unchanged by their existence, a property
enforced by a dedicated regression test treated as release-blocking.

- **Premium fee** (initial rate 1%) — applied when an option is purchased.
  The buyer pays the listed premium; a percentage is allocated to the
  protocol rather than entirely to the writer.
- **Settlement fee** (initial rate 3%) — applied only to winning payouts, at
  exercise or claim. Positions that expire worthless are never charged. The
  writer's ledger — collateral locked, collateral reclaimed — is identical
  with or without this fee.

Both rates are bounded by **immutable ceilings compiled into the contracts:
5% on premiums, 10% on payouts.** The contracts reject any rate above these
ceilings from any caller. Within the ceilings, rates are adjustable by a
narrowly scoped operator key that cannot redirect funds, cannot access any
position, and cannot modify any other parameter.

Collected fees flow to a treasury contract with equally bounded authority:
revenue is payable only to an address fixed permanently at deployment, and
the buyback allocation has a single permitted use — purchasing **PLM**
(fixed supply of 10,000,000; no mint function, no voting, no staking, no
governance rights) and burning it. Funds reserved for burning cannot be
withdrawn for any other purpose. All distributions and burns are executed
on-chain and independently auditable.

## Trust model

The complete list of what a Plume user relies upon:

1. **The oracle.** Settlement and exercise bind exclusively to the official
   Chainlink feeds on Robinhood Chain. Round-binding, freshness enforcement,
   and invalid-print rejection bound the impact of any single reading.
2. **The asset issuers.** Plume's contracts hold no administrative keys, but
   the assets they custody do. USDG's issuer can pause the token and freeze
   or remove balances from any address; the tokenized equities are regulated,
   upgradeable instruments with pause, blocklist, and administrative burn
   capabilities. Issuer action against the quote or underlying asset can
   freeze or seize collateral held by the protocol, including the market
   contracts' own balances. All collateralization guarantees in this document
   are subject to this dependency. Verified findings:
   [`validation/feed-report.md`](validation/feed-report.md).
3. **Implementation correctness.** The contracts are fuzz-tested against
   randomized action sequences on every change, have undergone adversarial
   review with the proof-of-concept suite committed to this repository
   (`test/Adversarial*.t.sol`), and are undergoing independent
   third-party audit.

**Market curation.** The factory is permissionless: any party can deploy a
market referencing any feed, and it will appear on the block explorer. Only
markets recorded in `deployments/{chainId}.json` are vetted by Plume.

**Jurisdictions.** Plume is not available to persons in the United States,
Canada, the United Kingdom, or Switzerland, consistent with the restrictions
on the underlying tokens. Nothing in this repository constitutes an offer or
solicitation in any jurisdiction where prohibited.

## Deployments

Rollout is phased by design: every market opens with conservative collateral
caps that widen as operating history accumulates, and each phase is verified
end-to-end on a live network before the next begins.

Verified on live testnet (2026-07-08): complete call and put lifecycles with
every balance transition asserted exactly — write → buy → secondary transfer
→ partial early exercise → buy-to-close → round-bound settlement → redeem →
reclaim — together with exact premium and payout fee splits, fee-neutral
writer reclaims, a full treasury cycle (distribute → buyback → burn), and
[autonomous settlement by the keeper](https://explorer.testnet.chain.robinhood.com/tx/0xb4ab2daf94792ca99d1b57d9e5686a0b851f3d86130f98819f447f337688fe14).
The same lifecycle passed 104/104 assertions against a fork of Robinhood
mainnet using the production NVDA feed and USDG.

| Chain | Factory | Markets | Notes |
|---|---|---|---|
| Testnet (46630) — public demo | See [`deployments/46630.json`](deployments/46630.json) | TSLA, AMD | Live faucet stock tokens; protocol-operated feed and quote (Chainlink publishes no feeds on the testnet) |
| Mainnet (4663) | Phased rollout in progress | NVDA first | Binds to the official Chainlink NVDA/USD proxy and USDG |

All deployed contracts are source-verified on Blockscout. The canonical
machine-readable registry is `deployments/{chainId}.json`, written
exclusively by the deployment tooling.

## Development

```bash
forge test -vv          # 85 tests: lifecycles, fuzz invariants, adversarial regressions
npm ci && npm run typecheck

npm run e2e             # full lifecycle against any deployed market, every delta asserted
npm run keeper          # settlement bot (operational convenience; untrusted by design)
npm run validate-feed   # oracle staleness monitor (launch-gate data)
npm run treasury-ops    # bounded operator CLI: status / distribute / buyback
```

Two invariants are enforced as release-blocking across the test suite:

```
totalSupply(series) == sold − redeemed − exercised − boughtToClose
contract balance    >= total outstanding obligations, at every step
```

Repository layout: contracts in [`src/`](src/) (entry point:
[`PlumeMarket.sol`](src/PlumeMarket.sol)); tests in [`test/`](test/);
deployment and operations tooling in [`script/`](script/); the settlement bot
in [`keeper/`](keeper/); the integration surface in
[`docs/INTERFACES.md`](docs/INTERFACES.md) with exported ABIs in
[`web/src/abi/`](web/src/abi/); due-diligence artifacts in
[`validation/`](validation/).

## License and security

MIT — see [LICENSE](LICENSE). Report vulnerabilities privately via GitHub
Security Advisories: [SECURITY.md](SECURITY.md). Findings against either
invariant above are classified critical: a supply defect is a
collateral-release defect.

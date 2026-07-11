# Frozen external API — Plume's integration surface

Integrators code against this file, not against src/; any change requires
updating this file first and re-exporting ABIs to `web/src/abi/`. Series ids: `keccak256(abi.encode(strike, expiry))`,
strike in feed decimals, expiry unix uint40. Option amounts are 1e18-scaled
(1e18 = one option on one token).

## PlumeCall / PlumePut (identical external surface; collateral differs)

```solidity
// write side
function writeAndList(uint128 strike, uint40 expiry, uint256 amount, uint128 premiumPerOption) external returns (uint256 offerId);
function cancelOffer(uint256 offerId, uint256 amount) external;
function buyToClose(bytes32 seriesId, uint256 amount) external;      // pre-expiry; bounded by caller's UNASSIGNED outstanding
function reclaim(bytes32 seriesId) external;                          // withdraws everything owed the writer NOW: assignment-released collateral any time; plus the open-position remainder once settled

// buy side
function buy(uint256 offerId, uint256 amount) external;               // mints series ERC-20 to buyer
function exercise(bytes32 seriesId, uint256 amount) external;         // any time pre-expiry; feed price fresh ≤30min; burns tokens
function redeem(bytes32 seriesId, uint256 amount) external;           // post-settlement; burns tokens

// settlement
function settle(bytes32 seriesId, uint80 roundId) external;           // round hint: first round with updatedAt >= expiry
function settleWorthlessFallback(bytes32 seriesId) external;          // only after expiry + 24h grace with no valid round

// views
function series(bytes32 seriesId) external view returns (uint128 strike, uint40 expiry, bool settled, uint128 payoutPerOption, uint256 totalOutstanding);
function seriesToken(bytes32 seriesId) external view returns (address); // 0x0 until first buy
function offers(uint256 offerId) external view returns (address writer, bytes32 seriesId, uint128 premiumPerOption, uint128 remaining);
function writerState(bytes32 seriesId, address writer) external view returns (uint256 unassignedOutstanding, uint256 assignedSoFar, uint256 releasedCollateral);
function maxCollateral() external view returns (uint256);
function totalLocked() external view returns (uint256);
function seriesIdFor(uint128 strike, uint40 expiry) external pure returns (bytes32);

// fees: value-splits only — writer collateral math is unchanged.
// premium fee (buy): writer receives (10000-premiumFeeBps)/10000 of the listed premium.
// settlement fee (exercise/redeem): holder receives (10000-settlementFeeBps)/10000 of the formula payout.
function premiumFeeBps() external view returns (uint16);      // launch 100; hard cap 500 (immutable)
function settlementFeeBps() external view returns (uint16);   // launch 300; hard cap 1000 (immutable)
function feeTreasury() external view returns (address);
function feeSetter() external view returns (address);
function setFees(uint16 newPremiumBps, uint16 newSettlementBps) external; // feeSetter only; FeeAboveCap above caps
```

Fee events: `FeesSet(oldP, oldS, newP, newS)`, `FeePaid(seriesId, payer, kind /*0 premium,1 settlement*/, amount)`.

Events: `SeriesCreated(seriesId, strike, expiry)`, `Written(seriesId, offerId, writer, amount, premiumPerOption)`,
`OfferCancelled(offerId, amount)`, `Bought(seriesId, offerId, buyer, amount, premiumPaid)`,
`SeriesTokenDeployed(seriesId, token)`, `Exercised(seriesId, holder, amount, price, payout)`,
`BoughtToClose(seriesId, writer, amount, collateralReleased)`, `Settled(seriesId, price, payoutPerOption)`,
`SettledWorthlessFallback(seriesId)`, `Redeemed(seriesId, holder, amount, paid)`, `Reclaimed(seriesId, writer, returned)`.

## PlumeSeriesToken

Minimal ERC-20, 18 decimals, `name()`/`symbol()` like `"NVDA 160C 2026-07-17"` / `"NVDA-C160-0717"`;
mint/burn callable only by its market.

## PlumeFactory

```solidity
constructor(IERC20 quote, PlumeCallDeployer cd, PlumePutDeployer pd, address feeTreasury, address feeSetter, uint16 premiumFeeBps, uint16 settlementFeeBps);
function deployMarket(address underlying, address feed, uint256 maxCallCollateral, uint256 maxPutCollateral) external returns (address call_, address put_);
function markets(uint256 i) external view returns (address underlying, address feed, address call_, address put_);
function marketsLength() external view returns (uint256);
```

Event: `MarketDeployed(underlying, feed, call, put, maxCallCollateral, maxPutCollateral)`.
No owner. Permissionless — the app curates via deployments/{chainId}.json only.
Fee params pass through to every market it deploys.

## FeeTreasury (all functions feeSetter-only; bounded powers)

```solidity
function distribute(address token) external;                 // split: burnShareBps -> one-way burn bucket, rest -> immutable revenueWallet
function buybackAndBurn(address feeToken, uint256 amountIn, uint256 minPlmOut, address[] calldata path, address router) external; // burn bucket -> PLM -> burn
function setBurnShare(uint16 newBps) external;                // <= 10000, either direction
function setMinDistribution(address token, uint256 amount) external;
function reserved(address token) external view returns (uint256);
function revenueWallet() external view returns (address);     // immutable
function plm() external view returns (address);               // immutable, fixed at deployment
```

Trust model for docs: the operator times operations and sets splits/rates
within immutable bounds, but can never send funds to an arbitrary address,
never pull funds back out of the burn bucket, and never touch user positions.

## deployments/{chainId}.json — extended schema

Adds top-level `"plmToken": "0x.."` and `"feeTreasury": "0x.."`.

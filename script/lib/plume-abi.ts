/**
 * Frozen Plume contract API as viem human-readable ABIs.
 *
 * Source of truth: docs/INTERFACES.md (frozen external contract API).
 * Tooling codes against THIS module, never against src/ internals. If
 * INTERFACES.md changes, update here first and re-run the e2e cycle.
 */
import { parseAbi } from "viem";

/** PlumeCall / PlumePut — identical external surface (collateral differs). */
export const plumeMarketAbi = parseAbi([
  // write side
  "function writeAndList(uint128 strike, uint40 expiry, uint256 amount, uint128 premiumPerOption) external returns (uint256 offerId)",
  "function cancelOffer(uint256 offerId, uint256 amount) external",
  "function buyToClose(bytes32 seriesId, uint256 amount) external",
  "function reclaim(bytes32 seriesId) external",
  // buy side
  "function buy(uint256 offerId, uint256 amount) external",
  "function exercise(bytes32 seriesId, uint256 amount) external",
  "function redeem(bytes32 seriesId, uint256 amount) external",
  // settlement
  "function settle(bytes32 seriesId, uint80 roundId) external",
  "function settleWorthlessFallback(bytes32 seriesId) external",
  // views
  "function series(bytes32 seriesId) external view returns (uint128 strike, uint40 expiry, bool settled, uint128 payoutPerOption, uint256 totalOutstanding)",
  "function seriesToken(bytes32 seriesId) external view returns (address)",
  "function offers(uint256 offerId) external view returns (address writer, bytes32 seriesId, uint128 premiumPerOption, uint128 remaining)",
  "function writerState(bytes32 seriesId, address writer) external view returns (uint256 unassignedOutstanding, uint256 assignedSoFar, uint256 releasedCollateral)",
  "function maxCollateral() external view returns (uint256)",
  "function totalLocked() external view returns (uint256)",
  "function seriesIdFor(uint128 strike, uint40 expiry) external pure returns (bytes32)",
  "function underlying() external view returns (address)",
  "function quote() external view returns (address)",
  "function feed() external view returns (address)",
  // fees (value splits only; writer collateral math unchanged)
  "function premiumFeeBps() external view returns (uint16)",
  "function settlementFeeBps() external view returns (uint16)",
  "function feeTreasury() external view returns (address)",
  "function feeSetter() external view returns (address)",
  "function MAX_PREMIUM_FEE_BPS() external view returns (uint16)",
  "function MAX_SETTLEMENT_FEE_BPS() external view returns (uint16)",
  "function setFees(uint16 newPremiumBps, uint16 newSettlementBps) external",
  // events
  "event SeriesCreated(bytes32 indexed seriesId, uint128 strike, uint40 expiry)",
  "event Written(bytes32 indexed seriesId, uint256 indexed offerId, address indexed writer, uint256 amount, uint128 premiumPerOption)",
  "event OfferCancelled(uint256 indexed offerId, uint256 amount)",
  "event Bought(bytes32 indexed seriesId, uint256 indexed offerId, address indexed buyer, uint256 amount, uint256 premiumPaid)",
  "event SeriesTokenDeployed(bytes32 indexed seriesId, address token)",
  "event Exercised(bytes32 indexed seriesId, address indexed holder, uint256 amount, uint256 price, uint256 payout)",
  "event BoughtToClose(bytes32 indexed seriesId, address indexed writer, uint256 amount, uint256 collateralReleased)",
  "event Settled(bytes32 indexed seriesId, uint256 settlementPrice, uint128 payoutPerOption)",
  "event SettledWorthlessFallback(bytes32 indexed seriesId)",
  "event Redeemed(bytes32 indexed seriesId, address indexed holder, uint256 amount, uint256 paid)",
  "event Reclaimed(bytes32 indexed seriesId, address indexed writer, uint256 returned)",
  "event FeesSet(uint16 oldPremiumBps, uint16 oldSettlementBps, uint16 newPremiumBps, uint16 newSettlementBps)",
  "event FeePaid(bytes32 indexed seriesId, address indexed payer, uint8 kind, uint256 amount)",
  // errors (for decoded reverts in tooling)
  "error CapReached()",
  "error AlreadySettled()",
  "error NotExpired()",
  "error NotSettled()",
  "error StalePrice()",
  "error BadRoundHint()",
  "error GraceNotOver()",
  "error FeedHasFreshRound()",
  "error ExceedsUnassigned()",
  "error SeriesExpired()",
  "error SeriesUnknown()",
  "error FeeAboveCap()",
  "error NotFeeSetter()",
]);

export const plumeFactoryAbi = parseAbi([
  "function deployMarket(address underlying, address feed, uint256 maxCallCollateral, uint256 maxPutCollateral) external returns (address call_, address put_)",
  "function markets(uint256 i) external view returns (address underlying, address feed, address call_, address put_)",
  "function marketsLength() external view returns (uint256)",
  "function quote() external view returns (address)",
  // fee pass-through (factory-level immutables, applied to every deployed market)
  "function feeTreasury() external view returns (address)",
  "function feeSetter() external view returns (address)",
  "function premiumFeeBps() external view returns (uint16)",
  "function settlementFeeBps() external view returns (uint16)",
  "event MarketDeployed(address indexed underlying, address indexed feed, address call, address put, uint256 maxCallCollateral, uint256 maxPutCollateral)",
]);

/** FeeTreasury — all mutating functions feeSetter-only (docs/INTERFACES.md). */
export const feeTreasuryAbi = parseAbi([
  "function distribute(address token) external",
  "function buybackAndBurn(address feeToken, uint256 amountIn, uint256 minPlmOut, address[] calldata path, address router) external",
  "function setBurnShare(uint16 newBps) external",
  "function setMinDistribution(address token, uint256 amount) external",
  "function reserved(address token) external view returns (uint256)",
  "function minDistribution(address token) external view returns (uint256)",
  "function burnShareBps() external view returns (uint16)",
  "function revenueWallet() external view returns (address)",
  "function plm() external view returns (address)",
  "function feeSetter() external view returns (address)",
  "function burnViaDeadAddress() external view returns (bool)",
  "event Distributed(address indexed token, uint256 toBurnBucket, uint256 toRevenue)",
  "event BoughtBackAndBurned(address indexed feeToken, uint256 amountIn, uint256 plmBurned)",
  "event BurnShareSet(uint16 oldBps, uint16 newBps)",
  "event MinDistributionSet(address indexed token, uint256 amount)",
  "error NotFeeSetter()",
  "error BadBps()",
  "error BelowMinDistribution()",
  "error ExceedsReserved()",
  "error BadPath()",
  "error TransferFailed()",
]);

/** PlumeSeriesToken — minimal ERC-20 (18 decimals), plus generic ERC-20 use. */
export const erc20Abi = parseAbi([
  "function name() external view returns (string)",
  "function symbol() external view returns (string)",
  "function decimals() external view returns (uint8)",
  "function totalSupply() external view returns (uint256)",
  "function balanceOf(address) external view returns (uint256)",
  "function allowance(address owner, address spender) external view returns (uint256)",
  "function approve(address spender, uint256 amount) external returns (bool)",
  "function transfer(address to, uint256 amount) external returns (bool)",
  "function transferFrom(address from, address to, uint256 amount) external returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

/** MockFeed (test/Mocks.sol) — testnet/local rehearsals ONLY, never mainnet. */
export const mockFeedAbi = parseAbi([
  "function pushRound(int256 answer) external",
  "function pushRoundWithTime(int256 answer, uint256 updatedAt) external",
  "function pushRoundAt(uint80 roundId, int256 answer, uint256 updatedAt) external",
  "function latestId() external view returns (uint80)",
  "function decimals() external view returns (uint8)",
]);

/** MockToken (test/Mocks.sol) — mintable test ERC-20. */
export const mockTokenAbi = parseAbi([
  "function mint(address to, uint256 amount) external",
  "function scheduleCorporateAction(uint256 newMultiplier, uint256 effectiveAt) external",
]);

/** MockPLM (test/Mocks.sol) — fixed-supply PLM stand-in with real burn(). TESTNET/LOCAL ONLY. */
export const mockPlmAbi = parseAbi(["function burn(uint256 amount) external"]);

/** MockRouter (test/Mocks.sol) — fixed-rate UniV2-style router for buyback rehearsals. */
export const mockRouterAbi = parseAbi([
  "function rate() external view returns (uint256)",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256 deadline) external returns (uint256[] memory amounts)",
]);

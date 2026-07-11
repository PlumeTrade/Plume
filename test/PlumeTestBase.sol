// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "forge-std/Test.sol";
import {PlumeCall} from "../src/PlumeCall.sol";
import {PlumePut} from "../src/PlumePut.sol";
import {PlumeMarket, IERC20, AggregatorV3Interface} from "../src/PlumeMarket.sol";
import {PlumeSeriesToken} from "../src/PlumeSeriesToken.sol";
import {FeeTreasury} from "../src/FeeTreasury.sol";
import {MockToken, MockFeed, MockPLM, MockRouter} from "./Mocks.sol";

/// Shared fixture. Deliberately mismatched decimals — underlying 18, quote 6,
/// feed 8 — so any hardcoded-decimals bug fails loudly.
abstract contract PlumeTestBase is Test {
    MockToken internal nvda; // 18 dp
    MockToken internal usdg; // 6 dp  (Paxos stables are inconsistent; never assume)
    MockFeed internal feed; // 8 dp

    PlumeCall internal callMkt;
    PlumePut internal putMkt;

    address internal writer = makeAddr("writer");
    address internal writer2 = makeAddr("writer2");
    address internal buyer = makeAddr("buyer");
    address internal buyer2 = makeAddr("buyer2");
    address internal keeper = makeAddr("keeper");

    // Fee fixtures. Default markets run at 0/0 bps so pre-fee suites keep
    // exact math; fee suites build their own markets via newFeeMarkets().
    address internal revenueWallet = makeAddr("revenueWallet");
    address internal feeSetter = makeAddr("feeSetter");
    MockPLM internal plm;
    FeeTreasury internal treasury;

    uint256 internal constant T0 = 1782864000; // 2026-07-01 00:00:00 UTC
    uint128 internal constant K160 = 160e8; // $160 in feed decimals

    function setUp() public virtual {
        vm.warp(T0);

        nvda = new MockToken("NVIDIA Stock Token", "NVDA", 18);
        usdg = new MockToken("Global Dollar", "USDG", 6);
        feed = new MockFeed(8);
        feed.pushRound(150e8); // live price at T0

        plm = new MockPLM();
        treasury = new FeeTreasury(revenueWallet, address(plm), feeSetter, 5000, false);

        callMkt = new PlumeCall(
            IERC20(address(nvda)), IERC20(address(usdg)), AggregatorV3Interface(address(feed)), 1_000e18, address(treasury), feeSetter, 0, 0
        );
        putMkt = new PlumePut(
            IERC20(address(nvda)), IERC20(address(usdg)), AggregatorV3Interface(address(feed)), 10_000_000e6, address(treasury), feeSetter, 0, 0
        );

        address[4] memory users = [writer, writer2, buyer, buyer2];
        for (uint256 i = 0; i < users.length; i++) {
            nvda.mint(users[i], 1_000e18);
            usdg.mint(users[i], 10_000_000e6);
            vm.startPrank(users[i]);
            nvda.approve(address(callMkt), type(uint256).max);
            usdg.approve(address(callMkt), type(uint256).max);
            nvda.approve(address(putMkt), type(uint256).max);
            usdg.approve(address(putMkt), type(uint256).max);
            vm.stopPrank();
        }
    }

    // ---------------------------------------------------------------- helpers

    function writeList(PlumeMarket m, address w, uint128 strike, uint40 expiry, uint256 amount, uint128 prem)
        internal
        returns (uint256 offerId, bytes32 sid)
    {
        vm.prank(w);
        offerId = m.writeAndList(strike, expiry, amount, prem);
        sid = m.seriesIdFor(strike, expiry);
    }

    function buyAll(PlumeMarket m, address b, uint256 offerId, uint256 amount) internal {
        vm.prank(b);
        m.buy(offerId, amount);
    }

    /// Push the settlement round: warp past expiry, publish `price`, return hint.
    function settleRound(uint40 expiry, int256 price) internal returns (uint80 hint) {
        if (block.timestamp < expiry + 60) vm.warp(uint256(expiry) + 60);
        feed.pushRound(price);
        hint = feed.latestId();
    }

    function tokenOf(PlumeMarket m, bytes32 sid) internal view returns (PlumeSeriesToken) {
        return PlumeSeriesToken(m.seriesToken(sid));
    }

    function fresh(int256 price) internal {
        feed.pushRound(price); // updatedAt = now
    }

    /// Fee-enabled market pair at launch rates (1% premium / 3% settlement),
    /// wired to the shared treasury; approvals set for all four actors.
    function newFeeMarkets(uint16 pBps, uint16 sBps) internal returns (PlumeCall c, PlumePut p) {
        c = new PlumeCall(
            IERC20(address(nvda)), IERC20(address(usdg)), AggregatorV3Interface(address(feed)), 1_000e18, address(treasury), feeSetter, pBps, sBps
        );
        p = new PlumePut(
            IERC20(address(nvda)), IERC20(address(usdg)), AggregatorV3Interface(address(feed)), 10_000_000e6, address(treasury), feeSetter, pBps, sBps
        );
        address[4] memory users = [writer, writer2, buyer, buyer2];
        for (uint256 i = 0; i < users.length; i++) {
            vm.startPrank(users[i]);
            nvda.approve(address(c), type(uint256).max);
            usdg.approve(address(c), type(uint256).max);
            nvda.approve(address(p), type(uint256).max);
            usdg.approve(address(p), type(uint256).max);
            vm.stopPrank();
        }
    }
}

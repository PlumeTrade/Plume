// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PlumeTestBase, PlumeMarket, PlumeSeriesToken} from "./PlumeTestBase.sol";
import {PlumeCall} from "../src/PlumeCall.sol";
import {PlumePut} from "../src/PlumePut.sol";
import {IERC20, AggregatorV3Interface} from "../src/PlumeMarket.sol";

/// Fee rule suite. The load-bearing test is fee-neutrality: for an
/// identical price path, the WRITER's total proceeds are byte-identical with
/// fees on vs off — fees only ever split what was already leaving toward the
/// buyer/holder. Treat any failure as stop-ship (same tier as conservation).
contract FeesTest is PlumeTestBase {
    uint40 internal EXP;

    function setUp() public override {
        super.setUp();
        EXP = uint40(1784246400);
    }

    // ------------------------------------------------------- premium fee

    function test_PremiumFeeSplit_ExactAtLaunchRate() public {
        (PlumeCall c,) = newFeeMarkets(100, 300); // 1% premium
        (uint256 offerId,) = writeList(c, writer, K160, EXP, 5e18, 3e6); // $3/opt -> $15 total

        uint256 wBefore = usdg.balanceOf(writer);
        uint256 bBefore = usdg.balanceOf(buyer);
        buyAll(c, buyer, offerId, 5e18);

        assertEq(bBefore - usdg.balanceOf(buyer), 15e6, "buyer pays the same listed total");
        assertEq(usdg.balanceOf(writer) - wBefore, 15e6 - 150_000, "writer gets 99%");
        assertEq(usdg.balanceOf(address(treasury)), 150_000, "treasury gets 1%");
    }

    function test_PremiumFeeSplit_AtCapAndZero() public {
        (PlumeCall cap,) = newFeeMarkets(500, 0); // 5% cap
        (uint256 o1,) = writeList(cap, writer, K160, EXP, 1e18, 10e6);
        uint256 wBefore = usdg.balanceOf(writer);
        buyAll(cap, buyer, o1, 1e18);
        assertEq(usdg.balanceOf(writer) - wBefore, 9_500_000, "95% at cap");
        assertEq(usdg.balanceOf(address(treasury)), 500_000);

        // zero-fee market: writer keeps everything
        (uint256 o2,) = writeList(callMkt, writer, K160, EXP, 1e18, 10e6);
        wBefore = usdg.balanceOf(writer);
        buyAll(callMkt, buyer, o2, 1e18);
        assertEq(usdg.balanceOf(writer) - wBefore, 10e6, "100% at zero bps");
    }

    function test_PremiumFeeRounding_FlooredFeeWriterKeepsWei() public {
        (PlumeCall c,) = newFeeMarkets(100, 0);
        (uint256 offerId,) = writeList(c, writer, K160, EXP, 1e18, 99); // premium 99 wei
        uint256 wBefore = usdg.balanceOf(writer);
        buyAll(c, buyer, offerId, 1e18);
        // fee = floor(99 * 100/10000) = 0 -> writer gets all 99
        assertEq(usdg.balanceOf(writer) - wBefore, 99);
        assertEq(usdg.balanceOf(address(treasury)), 0);
    }

    // ----------------------------------------------------- settlement fee

    function test_SettlementFeeOnRedeem_Exact() public {
        (PlumeCall c,) = newFeeMarkets(0, 300); // 3% settlement only
        (uint256 offerId, bytes32 sid) = writeList(c, writer, K160, EXP, 5e18, 0);
        buyAll(c, buyer, offerId, 5e18);

        uint80 hint = settleRound(EXP, 200e8); // payout 0.2/opt -> 1 NVDA total
        c.settle(sid, hint);

        uint256 bBefore = nvda.balanceOf(buyer);
        vm.prank(buyer);
        c.redeem(sid, 5e18);
        assertEq(nvda.balanceOf(buyer) - bBefore, 1e18 - 0.03e18, "holder gets 97%");
        assertEq(nvda.balanceOf(address(treasury)), 0.03e18, "treasury gets 3% in the collateral token");
    }

    function test_SettlementFeeOnExercise_Exact_AtCap() public {
        (PlumeCall c,) = newFeeMarkets(0, 1000); // 10% cap
        (uint256 offerId, bytes32 sid) = writeList(c, writer, K160, EXP, 4e18, 0);
        buyAll(c, buyer, offerId, 4e18);

        fresh(200e8); // p = 0.2e18
        uint256 bBefore = nvda.balanceOf(buyer);
        vm.prank(buyer);
        c.exercise(sid, 4e18); // formula payout 0.8 NVDA
        assertEq(nvda.balanceOf(buyer) - bBefore, 0.8e18 - 0.08e18, "holder gets 90%");
        assertEq(nvda.balanceOf(address(treasury)), 0.08e18);

        // writer released is computed on the FULL pre-fee payout
        (,, uint256 released) = c.writerState(sid, writer);
        assertEq(released, 4e18 - 0.8e18, "index tracks pre-fee amounts");
    }

    function test_SettlementFeeOnPut_QuoteToken() public {
        (, PlumePut p) = newFeeMarkets(0, 300);
        (uint256 offerId, bytes32 sid) = writeList(p, writer, K160, EXP, 5e18, 0);
        buyAll(p, buyer, offerId, 5e18);

        uint80 hint = settleRound(EXP, 120e8); // $40/opt -> 200e6 total
        p.settle(sid, hint);
        uint256 bBefore = usdg.balanceOf(buyer);
        vm.prank(buyer);
        p.redeem(sid, 5e18);
        assertEq(usdg.balanceOf(buyer) - bBefore, 200e6 - 6e6, "97% of $200");
        assertEq(usdg.balanceOf(address(treasury)), 6e6);
    }

    // ------------------------------------------- fee-neutrality (STOP-SHIP)

    /// Identical price path (buy -> partial exercise -> expiry ITM settle ->
    /// redeem -> reclaim) on a fee market and a zero-fee market: the WRITER's
    /// total token proceeds must be IDENTICAL to the wei. This guards the
    /// "collateral invariant untouched by fees" claim.
    function test_STOPSHIP_FeeNeutrality_WriterProceedsIdentical_Call() public {
        (PlumeCall feeC,) = newFeeMarkets(500, 1000); // worst case: both at cap
        uint256 wNoFee = _runCallPath(callMkt);
        uint256 wFee = _runCallPath(feeC);
        assertEq(wFee, wNoFee, "STOP-SHIP: writer proceeds differ with fees on");
    }

    function test_STOPSHIP_FeeNeutrality_WriterProceedsIdentical_Put() public {
        (, PlumePut feeP) = newFeeMarkets(500, 1000);
        uint256 wNoFee = _runPutPath(putMkt);
        uint256 wFee = _runPutPath(feeP);
        assertEq(wFee, wNoFee, "STOP-SHIP: writer proceeds differ with fees on");
    }

    /// Writer's collateral-token proceeds over a fixed path (premium excluded —
    /// the premium fee is a DISCLOSED split of writer income, not collateral).
    function _runCallPath(PlumeCall m) internal returns (uint256 writerCollateralProceeds) {
        uint256 snap = vm.snapshotState();
        (uint256 offerId, bytes32 sid) = writeList(m, writer, K160, EXP, 10e18, 0); // zero premium isolates collateral flows
        buyAll(m, buyer, offerId, 10e18);

        fresh(200e8);
        vm.prank(buyer);
        m.exercise(sid, 4e18);

        uint256 before = nvda.balanceOf(writer);
        vm.prank(writer);
        m.reclaim(sid); // assignment-released collateral

        uint80 hint = settleRound(EXP, 180e8);
        m.settle(sid, hint);
        vm.prank(buyer);
        m.redeem(sid, 6e18);
        vm.prank(writer);
        m.reclaim(sid); // post-settlement remainder
        writerCollateralProceeds = nvda.balanceOf(writer) - before;
        vm.revertToState(snap);
    }

    function _runPutPath(PlumePut m) internal returns (uint256 writerCollateralProceeds) {
        uint256 snap = vm.snapshotState();
        (uint256 offerId, bytes32 sid) = writeList(m, writer, K160, EXP, 10e18, 0);
        buyAll(m, buyer, offerId, 10e18);

        fresh(130e8);
        vm.prank(buyer);
        m.exercise(sid, 4e18);

        uint256 before = usdg.balanceOf(writer);
        vm.prank(writer);
        m.reclaim(sid);

        uint80 hint = settleRound(EXP, 140e8);
        m.settle(sid, hint);
        vm.prank(buyer);
        m.redeem(sid, 6e18);
        vm.prank(writer);
        m.reclaim(sid);
        writerCollateralProceeds = usdg.balanceOf(writer) - before;
        vm.revertToState(snap);
    }

    // ------------------------------------------------------------ fee caps

    function test_SetFees_WithinCapsInclZeroAndCapExact() public {
        (PlumeCall c,) = newFeeMarkets(100, 300);
        vm.prank(feeSetter);
        c.setFees(0, 0);
        assertEq(c.premiumFeeBps(), 0);
        vm.prank(feeSetter);
        c.setFees(500, 1000); // cap-exact
        assertEq(c.premiumFeeBps(), 500);
        assertEq(c.settlementFeeBps(), 1000);
        // both directions allowed
        vm.prank(feeSetter);
        c.setFees(50, 200);
        assertEq(c.premiumFeeBps(), 50);
    }

    function test_SetFees_AboveEitherCapReverts() public {
        (PlumeCall c,) = newFeeMarkets(100, 300);
        vm.startPrank(feeSetter);
        vm.expectRevert(PlumeMarket.FeeAboveCap.selector);
        c.setFees(501, 300);
        vm.expectRevert(PlumeMarket.FeeAboveCap.selector);
        c.setFees(100, 1001);
        vm.stopPrank();
    }

    function test_SetFees_NonFeeSetterReverts() public {
        (PlumeCall c,) = newFeeMarkets(100, 300);
        vm.prank(writer);
        vm.expectRevert(PlumeMarket.NotFeeSetter.selector);
        c.setFees(0, 0);
    }

    function test_ConstructorAboveCapReverts() public {
        vm.expectRevert(PlumeMarket.FeeAboveCap.selector);
        new PlumeCall(
            IERC20(address(nvda)), IERC20(address(usdg)), AggregatorV3Interface(address(feed)), 1e18, address(treasury), feeSetter, 501, 0
        );
        vm.expectRevert(PlumeMarket.FeeAboveCap.selector);
        new PlumePut(
            IERC20(address(nvda)), IERC20(address(usdg)), AggregatorV3Interface(address(feed)), 1e18, address(treasury), feeSetter, 0, 1001
        );
    }

    function test_RateChangeAppliesToVeryNextAction() public {
        (PlumeCall c,) = newFeeMarkets(0, 0);
        (uint256 offerId, bytes32 sid) = writeList(c, writer, K160, EXP, 2e18, 10e6);

        vm.prank(feeSetter);
        c.setFees(500, 1000);

        uint256 wBefore = usdg.balanceOf(writer);
        buyAll(c, buyer, offerId, 1e18); // next buy uses 5%
        assertEq(usdg.balanceOf(writer) - wBefore, 9_500_000);

        vm.prank(feeSetter);
        c.setFees(0, 0);
        wBefore = usdg.balanceOf(writer);
        buyAll(c, buyer, offerId, 1e18); // and back to 0%
        assertEq(usdg.balanceOf(writer) - wBefore, 10e6);

        // settlement side: change applies to next exercise
        vm.prank(feeSetter);
        c.setFees(0, 1000);
        fresh(200e8);
        uint256 bBefore = nvda.balanceOf(buyer);
        vm.prank(buyer);
        c.exercise(sid, 1e18);
        assertEq(nvda.balanceOf(buyer) - bBefore, 0.2e18 - 0.02e18, "10% on next exercise");
    }

    /// Fuzz: from ANY stored state the effective rate charged by buy() can
    /// never exceed the caps — setFees reverts above-cap, so the only
    /// reachable states are cap-bounded.
    function testFuzz_NoPathToEffectiveRateAboveCap(uint16 pBps, uint16 sBps, uint128 premium) public {
        (PlumeCall c,) = newFeeMarkets(100, 300);
        pBps = uint16(bound(pBps, 0, 2000));
        sBps = uint16(bound(sBps, 0, 3000));
        vm.prank(feeSetter);
        if (pBps > 500 || sBps > 1000) {
            vm.expectRevert(PlumeMarket.FeeAboveCap.selector);
            c.setFees(pBps, sBps);
            return; // state unchanged; stored rates remain <= caps
        }
        c.setFees(pBps, sBps);

        premium = uint128(bound(premium, 0, 100_000e6));
        (uint256 offerId,) = writeList(c, writer, K160, EXP, 1e18, premium);
        uint256 wBefore = usdg.balanceOf(writer);
        uint256 tBefore = usdg.balanceOf(address(treasury));
        buyAll(c, buyer, offerId, 1e18);
        uint256 fee = usdg.balanceOf(address(treasury)) - tBefore;
        uint256 writerGot = usdg.balanceOf(writer) - wBefore;
        assertEq(fee + writerGot, premium, "split is exact");
        assertLe(fee, uint256(premium) * 500 / 10_000, "premium fee can never exceed 5%");
    }
}

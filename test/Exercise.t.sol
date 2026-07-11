// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PlumeTestBase, PlumeMarket, PlumeSeriesToken} from "./PlumeTestBase.sol";

/// American exercise + pro-rata assignment index + buyToClose.
/// Calls: c = 1e18 (one NVDA per option). At S=$200, K=$160: p = 0.2e18.
contract ExerciseTest is PlumeTestBase {
    uint40 internal EXP;

    function setUp() public override {
        super.setUp();
        EXP = uint40(1784246400);
    }

    // ------------------------------------------------------- basic mechanics

    function test_PartialExercise_ThenExpirySettleRemainder() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 10e18, 3e6);
        buyAll(callMkt, buyer, offerId, 10e18);

        fresh(200e8); // fresh $200 print -> p = 0.2e18
        uint256 buyerNvda = nvda.balanceOf(buyer);
        vm.prank(buyer);
        callMkt.exercise(sid, 4e18);
        assertEq(nvda.balanceOf(buyer) - buyerNvda, 0.8e18, "4 x 0.2 NVDA intrinsic");
        assertEq(tokenOf(callMkt, sid).balanceOf(buyer), 6e18, "tokens burned");

        (uint256 unassigned, uint256 assigned, uint256 released) = callMkt.writerState(sid, writer);
        assertEq(unassigned, 6e18);
        assertEq(assigned, 4e18);
        assertEq(released, 4e18 - 0.8e18, "4 x (1 - 0.2) collateral released");

        // released collateral withdrawable BEFORE settlement
        uint256 wNvda = nvda.balanceOf(writer);
        vm.prank(writer);
        callMkt.reclaim(sid);
        assertEq(nvda.balanceOf(writer) - wNvda, 3.2e18);

        // remainder settles at expiry: S=$180 -> p* = 20/180 e18
        uint80 hint = settleRound(EXP, 180e8);
        callMkt.settle(sid, hint);
        uint256 pStar = uint256(20e8) * 1e18 / uint256(180e8);

        uint256 buyerNvda2 = nvda.balanceOf(buyer);
        vm.prank(buyer);
        callMkt.redeem(sid, 6e18);
        assertEq(nvda.balanceOf(buyer) - buyerNvda2, 6e18 * pStar / 1e18);

        vm.prank(writer);
        callMkt.reclaim(sid);
        assertLe(nvda.balanceOf(address(callMkt)), 2, "only rounding dust remains");
    }

    function test_MultiWriter_ProRataAssignmentSumsExactly() public {
        (uint256 o1, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 6e18, 3e6);
        (uint256 o2,) = writeList(callMkt, writer2, K160, EXP, 4e18, 3e6);
        buyAll(callMkt, buyer, o1, 6e18);
        buyAll(callMkt, buyer, o2, 4e18); // 10 outstanding: w1 60%, w2 40%

        fresh(200e8);
        vm.prank(buyer);
        callMkt.exercise(sid, 5e18); // half of everyone

        (uint256 u1, uint256 a1, uint256 r1) = callMkt.writerState(sid, writer);
        (uint256 u2, uint256 a2, uint256 r2) = callMkt.writerState(sid, writer2);
        assertEq(u1, 3e18, "w1 unassigned 60% of 5 remaining");
        assertEq(u2, 2e18, "w2 unassigned 40% of 5 remaining");
        assertEq(a1, 3e18, "w1 assigned pro-rata");
        assertEq(a2, 2e18, "w2 assigned pro-rata");
        assertEq(a1 + a2, 5e18, "assignment sums exactly");
        // each released (1 - 0.2) per assigned option
        assertEq(r1, 3e18 - 0.6e18);
        assertEq(r2, 2e18 - 0.4e18);

        // total consumed == total paid to the exerciser
        assertEq((a1 + a2) - (r1 + r2) - 0, 1e18, "5 x 0.2 consumed across writers");
    }

    function test_ExerciseRequiresFreshPrice() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 2e18, 1e6);
        buyAll(callMkt, buyer, offerId, 2e18);

        fresh(200e8);
        vm.warp(block.timestamp + 31 minutes); // stale by 1 minute
        vm.prank(buyer);
        vm.expectRevert(PlumeMarket.StalePrice.selector);
        callMkt.exercise(sid, 1e18);

        fresh(200e8); // new print
        vm.prank(buyer);
        callMkt.exercise(sid, 1e18); // fine now
    }

    function test_ExerciseAfterExpiryReverts() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 1e18, 1e6);
        buyAll(callMkt, buyer, offerId, 1e18);
        vm.warp(uint256(EXP));
        fresh(200e8);
        vm.prank(buyer);
        vm.expectRevert(PlumeMarket.SeriesExpired.selector);
        callMkt.exercise(sid, 1e18);
    }

    function test_ExerciseMoreThanHeldReverts() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 2e18, 1e6);
        buyAll(callMkt, buyer, offerId, 1e18);
        fresh(200e8);
        vm.prank(buyer);
        vm.expectRevert(PlumeSeriesToken.InsufficientBalance.selector);
        callMkt.exercise(sid, 2e18);
    }

    // ---------------------------------------------------------- epoch rolls

    function test_FullExercise_EpochRolls_SeriesReusable() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 5e18, 1e6);
        buyAll(callMkt, buyer, offerId, 5e18);

        fresh(200e8);
        vm.prank(buyer);
        callMkt.exercise(sid, 5e18); // wipes the epoch

        (uint64 epoch, uint192 scale,) = callMkt.seriesState(sid);
        assertEq(epoch, 1, "epoch rolled");
        assertEq(uint256(scale), 1e27, "scale reset");

        (uint256 u1, uint256 a1, uint256 r1) = callMkt.writerState(sid, writer);
        assertEq(u1, 0);
        assertEq(a1, 5e18);
        assertEq(r1, 5e18 - 1e18, "5 x 0.8 released");

        // the series remains writable in the new epoch; old writer state settles cleanly
        (uint256 o2,) = writeList(callMkt, writer2, K160, EXP, 3e18, 1e6);
        buyAll(callMkt, buyer2, o2, 3e18);
        fresh(200e8);
        vm.prank(buyer2);
        callMkt.exercise(sid, 1e18);

        (uint256 u2,,) = callMkt.writerState(sid, writer2);
        // scale floors (1/3 is not exact in RAY) — up to 1 wei short, contract-favoring
        assertApproxEqAbs(u2, 2e18, 1, "new-epoch writer unaffected by old epoch");

        vm.prank(writer);
        callMkt.reclaim(sid);
        (,, uint256 r1After) = callMkt.writerState(sid, writer);
        assertEq(r1After, 0, "old-epoch credit paid out");
    }

    // ------------------------------------------------------------ buyToClose

    function test_BuyToClose_PartialAndFull() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 10e18, 3e6);
        buyAll(callMkt, buyer, offerId, 10e18);

        // writer acquires 6 tokens back on "secondary" (direct transfer here)
        PlumeSeriesToken _tok = tokenOf(callMkt, sid);
        vm.prank(buyer);
        _tok.transfer(writer, 6e18);

        uint256 wNvda = nvda.balanceOf(writer);
        vm.prank(writer);
        callMkt.buyToClose(sid, 4e18); // partial
        assertEq(nvda.balanceOf(writer) - wNvda, 4e18, "collateral released 1:1");

        (uint256 unassigned,,) = callMkt.writerState(sid, writer);
        assertEq(unassigned, 6e18);
        (,,,, uint256 outstanding) = callMkt.series(sid);
        assertEq(outstanding, 6e18);

        vm.prank(writer);
        callMkt.buyToClose(sid, 2e18); // rest of what they hold
        assertEq(tokenOf(callMkt, sid).balanceOf(writer), 0);
    }

    function test_BuyToClose_BoundedByUnassignedOutstanding() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 10e18, 3e6);
        buyAll(callMkt, buyer, offerId, 10e18);

        fresh(200e8);
        vm.prank(buyer);
        callMkt.exercise(sid, 4e18); // unassigned drops to 6

        PlumeSeriesToken _tok = tokenOf(callMkt, sid);
        vm.prank(buyer);
        _tok.transfer(writer, 6e18); // writer holds 6 tokens

        vm.prank(writer);
        vm.expectRevert(PlumeMarket.ExceedsUnassigned.selector);
        callMkt.buyToClose(sid, 6e18 + 1);

        vm.prank(writer);
        callMkt.buyToClose(sid, 6e18); // exactly the unassigned outstanding is fine

        (,,,, uint256 outstanding) = callMkt.series(sid);
        assertEq(outstanding, 0, "book fully closed");
    }

    function test_BuyToClose_NonWriterReverts() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 2e18, 1e6);
        buyAll(callMkt, buyer, offerId, 2e18);

        vm.prank(buyer); // holds tokens but wrote nothing
        vm.expectRevert(PlumeMarket.ExceedsUnassigned.selector);
        callMkt.buyToClose(sid, 1e18);
    }

    function test_BuyToClose_PostExpiryReverts() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 2e18, 1e6);
        buyAll(callMkt, buyer, offerId, 2e18);
        PlumeSeriesToken _tok = tokenOf(callMkt, sid);
        vm.prank(buyer);
        _tok.transfer(writer, 2e18);

        vm.warp(uint256(EXP));
        vm.prank(writer);
        vm.expectRevert(PlumeMarket.SeriesExpired.selector);
        callMkt.buyToClose(sid, 1e18);
    }

    function test_Interleaving_ExerciseCloseExerciseSettle() public {
        (uint256 o1, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 6e18, 3e6);
        (uint256 o2,) = writeList(callMkt, writer2, K160, EXP, 6e18, 3e6);
        buyAll(callMkt, buyer, o1, 6e18);
        buyAll(callMkt, buyer, o2, 6e18); // 12 outstanding

        fresh(200e8);
        vm.prank(buyer);
        callMkt.exercise(sid, 3e18); // 9 left; each writer 4.5 unassigned

        PlumeSeriesToken _tok = tokenOf(callMkt, sid);
        vm.prank(buyer);
        _tok.transfer(writer, 3e18);
        vm.prank(writer);
        callMkt.buyToClose(sid, 3e18); // w1: 1.5 unassigned; 6 outstanding

        fresh(240e8); // deeper ITM: p = 80/240 e18 = 1/3
        vm.prank(buyer);
        callMkt.exercise(sid, 3e18); // halves everyone: w1 0.75, w2 2.25

        (uint256 u1,,) = callMkt.writerState(sid, writer);
        (uint256 u2,,) = callMkt.writerState(sid, writer2);
        assertEq(u1, 0.75e18);
        assertEq(u2, 2.25e18);

        uint80 hint = settleRound(EXP, 150e8); // OTM close
        callMkt.settle(sid, hint);

        vm.prank(buyer);
        callMkt.redeem(sid, 3e18); // remaining tokens, worthless
        vm.startPrank(writer);
        callMkt.reclaim(sid);
        vm.stopPrank();
        vm.prank(writer2);
        callMkt.reclaim(sid);

        assertLe(nvda.balanceOf(address(callMkt)), 4, "only wei-level dust left");
    }

    function test_OTMExerciseAllowed_PaysZero_ReleasesWriter() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 2e18, 1e6);
        buyAll(callMkt, buyer, offerId, 2e18);

        fresh(150e8); // OTM
        uint256 buyerNvda = nvda.balanceOf(buyer);
        vm.prank(buyer);
        callMkt.exercise(sid, 2e18); // burning worthless-right-now options is the holder's choice
        assertEq(nvda.balanceOf(buyer), buyerNvda, "zero intrinsic");

        (,, uint256 released) = callMkt.writerState(sid, writer);
        assertEq(released, 2e18, "writer fully released");
    }
}

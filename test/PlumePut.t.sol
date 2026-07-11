// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PlumeTestBase, PlumeMarket, PlumeSeriesToken} from "./PlumeTestBase.sol";
import {PlumePut} from "../src/PlumePut.sol";
import {IERC20, AggregatorV3Interface} from "../src/PlumeMarket.sol";
import {MockToken} from "./Mocks.sol";

/// Put mirror — all quote-side math runs in 6dp USDG against an 8dp feed, so
/// any hardcoded 18dp assumption fails here.
contract PlumePutTest is PlumeTestBase {
    uint40 internal EXP;

    function setUp() public override {
        super.setUp();
        EXP = uint40(1784246400); // 2026-07-17
    }

    function test_CollateralIsStrikeInQuote() public {
        // K = $160 (160e8 feed dp) -> 160e6 quote dp per option
        writeList(putMkt, writer, K160, EXP, 5e18, 3e6);
        assertEq(usdg.balanceOf(address(putMkt)), 800e6, "5 options x $160 in 6dp quote");
    }

    function test_LifecycleITM() public {
        (uint256 offerId, bytes32 sid) = writeList(putMkt, writer, K160, EXP, 5e18, 3e6);
        buyAll(putMkt, buyer, offerId, 5e18);

        uint80 hint = settleRound(EXP, 120e8); // ITM put: payout $40/option = 40e6
        putMkt.settle(sid, hint);

        uint256 buyerBefore = usdg.balanceOf(buyer);
        vm.prank(buyer);
        putMkt.redeem(sid, 5e18);
        assertEq(usdg.balanceOf(buyer) - buyerBefore, 200e6, "5 x $40");

        uint256 writerBefore = usdg.balanceOf(writer);
        vm.prank(writer);
        putMkt.reclaim(sid);
        assertEq(usdg.balanceOf(writer) - writerBefore, 600e6, "remainder");
        assertEq(usdg.balanceOf(address(putMkt)), 0, "vault empty");
    }

    function test_LifecycleOTM() public {
        (uint256 offerId, bytes32 sid) = writeList(putMkt, writer, K160, EXP, 2e18, 1e6);
        buyAll(putMkt, buyer, offerId, 2e18);

        uint80 hint = settleRound(EXP, 190e8); // OTM
        putMkt.settle(sid, hint);

        vm.prank(buyer);
        putMkt.redeem(sid, 2e18);

        uint256 writerBefore = usdg.balanceOf(writer);
        vm.prank(writer);
        putMkt.reclaim(sid);
        assertEq(usdg.balanceOf(writer) - writerBefore, 320e6, "full collateral back");
    }

    function test_ExtremePrice_SNearZero_PaysFullStrikeAtMost() public {
        (uint256 offerId, bytes32 sid) = writeList(putMkt, writer, K160, EXP, 1e18, 1e6);
        buyAll(putMkt, buyer, offerId, 1e18);

        uint80 hint = settleRound(EXP, 1); // S -> 0: worst drain direction for puts
        putMkt.settle(sid, hint);
        (,,, uint128 p,) = putMkt.series(sid);
        assertLe(p, 160e6, "payout can never exceed locked strikeInQuote");

        vm.prank(buyer);
        putMkt.redeem(sid, 1e18);
        assertLe(usdg.balanceOf(address(putMkt)), 160e6, "no overdraw");
    }

    function test_ZeroPrintRejectedEverywhere() public {
        // A zero print would make every put pay full strike — must revert
        (uint256 offerId, bytes32 sid) = writeList(putMkt, writer, K160, EXP, 1e18, 1e6);
        buyAll(putMkt, buyer, offerId, 1e18);

        // exercise path
        vm.warp(uint256(EXP) - 1 days);
        feed.pushRound(0);
        vm.prank(buyer);
        vm.expectRevert(PlumeMarket.StalePrice.selector);
        putMkt.exercise(sid, 1e18);

        // settle path
        vm.warp(uint256(EXP) + 60);
        feed.pushRound(0);
        uint80 zeroHint = feed.latestId();
        vm.expectRevert(PlumeMarket.BadRoundHint.selector);
        putMkt.settle(sid, zeroHint);
    }

    function test_PutExerciseITM() public {
        (uint256 offerId, bytes32 sid) = writeList(putMkt, writer, K160, EXP, 4e18, 2e6);
        buyAll(putMkt, buyer, offerId, 4e18);

        fresh(130e8); // $30 ITM, fresh print
        uint256 buyerBefore = usdg.balanceOf(buyer);
        vm.prank(buyer);
        putMkt.exercise(sid, 4e18);
        assertEq(usdg.balanceOf(buyer) - buyerBefore, 120e6, "4 x $30 intrinsic");

        // everything assigned -> writer's released = 4 x (160 - 30) = $520
        vm.prank(writer);
        putMkt.reclaim(sid);
        assertEq(usdg.balanceOf(address(putMkt)), 0, "fully unwound at these round numbers");
    }

    function test_StrikeTooLargeReverts() public {
        // With an 18dp quote, strikeInQuote = uint128.max * 1e18 / 1e8 overflows
        // uint128 and must be rejected up front (payoutPerOption storage width).
        MockToken dai18 = new MockToken("Dai-like", "DAI18", 18);
        PlumePut put18 =
            new PlumePut(
                IERC20(address(nvda)), IERC20(address(dai18)), AggregatorV3Interface(address(feed)), type(uint256).max, address(treasury), feeSetter, 0, 0
            );
        vm.expectRevert(PlumeMarket.BadStrike.selector);
        put18.writeAndList(type(uint128).max, EXP, 1, 0);
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PlumeTestBase, PlumeMarket, PlumeSeriesToken} from "./PlumeTestBase.sol";

contract PlumeCallTest is PlumeTestBase {
    uint40 internal EXP; // 2026-07-17 00:00 UTC

    function setUp() public override {
        super.setUp();
        EXP = uint40(1784246400);
    }

    // ------------------------------------------------------------- lifecycle

    function test_LifecycleITM() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 5e18, 3e6); // $3/option premium
        assertEq(nvda.balanceOf(address(callMkt)), 5e18, "collateral locked");

        uint256 writerUsdgBefore = usdg.balanceOf(writer);
        buyAll(callMkt, buyer, offerId, 5e18);
        assertEq(usdg.balanceOf(writer) - writerUsdgBefore, 15e6, "premium writer<-buyer");

        PlumeSeriesToken tok = tokenOf(callMkt, sid);
        assertEq(tok.balanceOf(buyer), 5e18, "series tokens minted");

        uint80 hint = settleRound(EXP, 200e8); // ITM: payout = 40/200 = 0.2 tokens/option
        vm.prank(keeper);
        callMkt.settle(sid, hint);

        uint256 buyerNvdaBefore = nvda.balanceOf(buyer);
        vm.prank(buyer);
        callMkt.redeem(sid, 5e18);
        assertEq(nvda.balanceOf(buyer) - buyerNvdaBefore, 1e18, "holder payout 5 * 0.2");
        assertEq(tok.balanceOf(buyer), 0, "tokens burned");

        uint256 writerNvdaBefore = nvda.balanceOf(writer);
        vm.prank(writer);
        callMkt.reclaim(sid);
        assertEq(nvda.balanceOf(writer) - writerNvdaBefore, 4e18, "writer remainder");
        assertEq(nvda.balanceOf(address(callMkt)), 0, "vault empty");
    }

    function test_LifecycleOTM() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 3e18, 2e6);
        buyAll(callMkt, buyer, offerId, 3e18);

        uint80 hint = settleRound(EXP, 150e8); // OTM
        callMkt.settle(sid, hint);

        uint256 buyerNvdaBefore = nvda.balanceOf(buyer);
        vm.prank(buyer);
        callMkt.redeem(sid, 3e18);
        assertEq(nvda.balanceOf(buyer), buyerNvdaBefore, "worthless redeem pays 0");

        uint256 writerNvdaBefore = nvda.balanceOf(writer);
        vm.prank(writer);
        callMkt.reclaim(sid);
        assertEq(nvda.balanceOf(writer) - writerNvdaBefore, 3e18, "full collateral back");
    }

    function test_SecondaryTransferThenRedeem() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 2e18, 1e6);
        buyAll(callMkt, buyer, offerId, 2e18);

        PlumeSeriesToken tok = tokenOf(callMkt, sid);
        vm.prank(buyer);
        tok.transfer(buyer2, 2e18); // plain ERC-20 secondary transfer

        uint80 hint = settleRound(EXP, 200e8);
        callMkt.settle(sid, hint);

        vm.prank(buyer2);
        callMkt.redeem(sid, 2e18);
        assertEq(nvda.balanceOf(buyer2), 1_000e18 + 0.4e18, "new holder collects payout");
    }

    function test_CancelUnsoldReturnsCollateral() public {
        (uint256 offerId,) = writeList(callMkt, writer, K160, EXP, 5e18, 3e6);
        buyAll(callMkt, buyer, offerId, 2e18);

        vm.prank(writer);
        callMkt.cancelOffer(offerId, 3e18);
        assertEq(nvda.balanceOf(writer), 1_000e18 - 2e18, "unsold back, sold stays");

        vm.prank(writer);
        vm.expectRevert(PlumeMarket.BadAmount.selector);
        callMkt.cancelOffer(offerId, 1); // nothing left
    }

    // ------------------------------------------------------------------- cap

    function test_CapReached() public {
        writeList(callMkt, writer, K160, EXP, 600e18, 1e6);
        (uint256 o2,) = writeList(callMkt, writer2, K160, EXP, 400e18, 1e6); // exactly at 1000e18 cap

        vm.prank(writer);
        vm.expectRevert(PlumeMarket.CapReached.selector);
        callMkt.writeAndList(K160, EXP, 1, 1e6);

        // freeing collateral reopens capacity
        vm.prank(writer2);
        callMkt.cancelOffer(o2, 100e18);
        vm.prank(writer);
        callMkt.writeAndList(K160, EXP, 100e18, 1e6);
    }

    // -------------------------------------------------- corporate action guard

    function test_BlocksWriteAcrossScheduledCorporateAction() public {
        nvda.scheduleCorporateAction(10e18, uint256(EXP) - 1 days); // 10:1 split before expiry

        vm.prank(writer);
        vm.expectRevert(abi.encodeWithSelector(PlumeMarket.CorporateActionScheduled.selector, uint256(EXP) - 1 days));
        callMkt.writeAndList(K160, EXP, 1e18, 1e6);

        // an expiry BEFORE the action is fine
        vm.prank(writer);
        callMkt.writeAndList(K160, uint40(uint256(EXP) - 2 days), 1e18, 1e6);
    }

    // ------------------------------------------------- round-bound settlement

    function test_SettleDeterministic_AnyCallerAnyTime() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 1e18, 1e6);
        buyAll(callMkt, buyer, offerId, 1e18);

        uint80 hint = settleRound(EXP, 187e8);
        // more rounds arrive later with very different prices
        vm.warp(uint256(EXP) + 10 hours);
        feed.pushRound(120e8);
        vm.warp(uint256(EXP) + 20 hours);
        feed.pushRound(260e8);

        uint256 snap = vm.snapshotState();
        vm.prank(keeper);
        callMkt.settle(sid, hint);
        (,,, uint128 p1,) = callMkt.series(sid);

        vm.revertToState(snap);
        vm.warp(uint256(EXP) + 6 days); // long after grace — settle still works with the historical hint
        vm.prank(buyer2);
        callMkt.settle(sid, hint);
        (,,, uint128 p2,) = callMkt.series(sid);

        assertEq(p1, p2, "identical settlement price regardless of caller/timing");
        assertEq(p1, uint128(uint256(187e8 - 160e8) * 1e18 / 187e8), "priced at the EARLIEST >= expiry round");
    }

    function test_SettleRejectsWrongHints() public {
        (, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 1e18, 1e6);

        // a pre-expiry round exists
        vm.warp(uint256(EXP) - 1 hours);
        feed.pushRound(170e8);
        uint80 earlyRound = feed.latestId();

        // two post-expiry rounds
        uint80 first = settleRound(EXP, 180e8);
        vm.warp(uint256(EXP) + 2 hours);
        feed.pushRound(190e8);
        uint80 second = feed.latestId();

        vm.expectRevert(PlumeMarket.BadRoundHint.selector);
        callMkt.settle(sid, earlyRound); // too early: updatedAt < expiry

        vm.expectRevert(PlumeMarket.BadRoundHint.selector);
        callMkt.settle(sid, second); // too late: previous round already >= expiry

        callMkt.settle(sid, first); // the earliest — accepted
    }

    function test_SettleRejectsZeroAndNegativeAnswer() public {
        (, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 1e18, 1e6);

        vm.warp(uint256(EXP) + 60);
        feed.pushRound(0);
        uint80 zeroRound = feed.latestId();
        vm.expectRevert(PlumeMarket.BadRoundHint.selector);
        callMkt.settle(sid, zeroRound);

        feed.pushRoundWithTime(-1, block.timestamp);
        uint80 negRound = feed.latestId();
        vm.expectRevert(PlumeMarket.BadRoundHint.selector);
        callMkt.settle(sid, negRound);

        // an invalid previous print does not block the first VALID round (documented edge)
        feed.pushRound(175e8);
        callMkt.settle(sid, feed.latestId());
        (,,, uint128 p,) = callMkt.series(sid);
        assertEq(p, uint128(uint256(15e8) * 1e18 / 175e8));
    }

    function test_SettleBeforeExpiryReverts() public {
        (, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 1e18, 1e6);
        feed.pushRound(200e8);
        uint80 hint = feed.latestId();
        vm.expectRevert(PlumeMarket.NotExpired.selector);
        callMkt.settle(sid, hint);
    }

    // ---------------------------------------------------- worthless fallback

    function test_WorthlessFallback_OnlyWhenFeedTrulySilent() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 2e18, 1e6);
        buyAll(callMkt, buyer, offerId, 2e18);
        // last round long before expiry; feed then goes silent
        vm.warp(uint256(EXP) - 2 days);
        feed.pushRound(210e8);

        vm.warp(uint256(EXP) + 12 hours);
        vm.expectRevert(PlumeMarket.GraceNotOver.selector);
        callMkt.settleWorthlessFallback(sid);

        vm.warp(uint256(EXP) + 24 hours + 1);
        callMkt.settleWorthlessFallback(sid);
        (,, bool settled, uint128 p,) = callMkt.series(sid);
        assertTrue(settled);
        assertEq(p, 0, "holders zero");

        vm.prank(writer);
        callMkt.reclaim(sid);
        assertEq(nvda.balanceOf(writer), 1_000e18, "writers made whole");
    }

    function test_WorthlessFallback_BlockedWhenValidRoundExists() public {
        (, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 1e18, 1e6);
        settleRound(EXP, 200e8); // valid settlement round exists

        vm.warp(uint256(EXP) + 24 hours + 1);
        vm.expectRevert(PlumeMarket.FeedHasFreshRound.selector);
        callMkt.settleWorthlessFallback(sid);
    }

    // ---------------------------------------------------------------- extremes

    function test_ExtremePrices() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 1e18, 1e6);
        buyAll(callMkt, buyer, offerId, 1e18);

        uint80 hint = settleRound(EXP, 1e30); // absurd melt-up
        callMkt.settle(sid, hint);
        (,,, uint128 p,) = callMkt.series(sid);
        assertLt(p, 1e18, "payout strictly below one token at ANY price");

        vm.prank(buyer);
        callMkt.redeem(sid, 1e18);
        vm.prank(writer);
        callMkt.reclaim(sid);
        assertGe(nvda.balanceOf(address(callMkt)), 0);
    }

    // -------------------------------------------------------- token metadata

    function test_SeriesTokenMetadataAndCloneIsolation() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 1e18, 1e6);
        buyAll(callMkt, buyer, offerId, 1e18);

        PlumeSeriesToken tok = tokenOf(callMkt, sid);
        assertEq(tok.name(), "NVDA 160C 2026-07-17");
        assertEq(tok.symbol(), "NVDA-C160-0717");
        assertEq(tok.decimals(), 18);
        assertEq(tok.market(), address(callMkt));

        vm.expectRevert(PlumeSeriesToken.OnlyMarket.selector);
        tok.mint(buyer, 1e18);
        vm.expectRevert(PlumeSeriesToken.AlreadyInitialized.selector);
        tok.initialize("x", "x");

        // second series gets its own clone with independent state
        (uint256 o2, bytes32 sid2) = writeList(callMkt, writer, 170e8, EXP, 1e18, 1e6);
        buyAll(callMkt, buyer, o2, 1e18);
        PlumeSeriesToken tok2 = tokenOf(callMkt, sid2);
        assertTrue(address(tok2) != address(tok));
        assertEq(tok2.symbol(), "NVDA-C170-0717");
        assertEq(tok.totalSupply(), 1e18);
        assertEq(tok2.totalSupply(), 1e18);
    }

    // -------------------------------------------------------------- rounding

    function test_RoundingDustStaysInContract() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 3, 0); // 3 wei of options
        buyAll(callMkt, buyer, offerId, 3);

        uint80 hint = settleRound(EXP, 200e8);
        callMkt.settle(sid, hint);

        uint256 buyerBefore = nvda.balanceOf(buyer);
        vm.prank(buyer);
        callMkt.redeem(sid, 3);
        assertEq(nvda.balanceOf(buyer), buyerBefore, "payout floors to 0");

        uint256 writerBefore = nvda.balanceOf(writer);
        vm.prank(writer);
        callMkt.reclaim(sid); // gross floor(3)=3, deduction ceil(0.6)=1 -> 2 back
        assertEq(nvda.balanceOf(writer) - writerBefore, 2);
        assertEq(nvda.balanceOf(address(callMkt)), 1, "1 wei dust stays in the vault");
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PlumeTestBase, PlumeMarket, PlumeSeriesToken} from "./PlumeTestBase.sol";
import {PlumeCall} from "../src/PlumeCall.sol";
import {PlumePut} from "../src/PlumePut.sol";
import {MockToken} from "./Mocks.sol";

/// Conservation invariant (STOP-SHIP): for every series token,
///   totalSupply == sold − redeemed − exercised − boughtToClose
/// and contract balance >= outstanding obligations at EVERY step, under any
/// interleaving of write/buy/transfer/exercise/close/cancel/warp, then a full
/// unwind (settle -> everyone redeems/reclaims/cancels) must pay every claim
/// without reverting, leaving only bounded rounding dust.
///
/// Fuzzed as a sequence interpreter: 48 opcodes drive both the call market
/// (18dp collateral) and the put market (6dp collateral) through the same
/// stream. 256 runs (default fuzz.runs).
contract ConservationTest is PlumeTestBase {
    uint40 internal EXP;

    // ghosts (per run, single series)
    uint256 internal gSold;
    uint256 internal gRedeemed;
    uint256 internal gExercised;
    uint256 internal gClosed;
    uint80 internal gSettleHint; // first round with updatedAt >= expiry

    address[4] internal actors;
    uint256[] internal liveOffers;

    function setUp() public override {
        super.setUp();
        EXP = uint40(T0 + 20 days);
        actors = [writer, writer2, buyer, buyer2];
    }

    function testFuzz_ConservationCall(uint8[48] calldata ops, uint64 settlePriceSeed) public {
        _run(callMkt, nvda, ops, settlePriceSeed);
    }

    function testFuzz_ConservationPut(uint8[48] calldata ops, uint64 settlePriceSeed) public {
        _run(putMkt, usdg, ops, settlePriceSeed);
    }

    /// The invariant must hold with fees ACTIVE: fees are pushed to
    /// the treasury in the same transaction, so balance == totalLocked and the
    /// supply ledger are unaffected at every step.
    function testFuzz_ConservationCallWithFees(uint8[48] calldata ops, uint64 settlePriceSeed) public {
        (PlumeCall c,) = newFeeMarkets(100, 300);
        _run(c, nvda, ops, settlePriceSeed);
    }

    function testFuzz_ConservationPutWithFees(uint8[48] calldata ops, uint64 settlePriceSeed) public {
        (, PlumePut p) = newFeeMarkets(100, 300);
        _run(p, usdg, ops, settlePriceSeed);
    }

    // ------------------------------------------------------------ interpreter

    function _run(PlumeMarket m, MockToken collat, uint8[48] calldata ops, uint64 settlePriceSeed) internal {
        bytes32 sid = m.seriesIdFor(K160, EXP);

        for (uint256 i = 0; i < ops.length; i++) {
            _step(m, sid, ops[i], uint8(uint256(keccak256(abi.encode(ops[i], i)))));
            _checkStepInvariants(m, collat, sid);
        }

        _unwind(m, collat, sid, settlePriceSeed);
    }

    function _step(PlumeMarket m, bytes32 sid, uint8 op, uint8 arg) internal {
        uint256 kind = op % 9;
        address actor = actors[arg % 4];
        bool preExpiry = block.timestamp < EXP;

        if (kind == 0 && preExpiry) {
            // write: 1..16 options
            uint256 amt = (uint256(arg) % 16 + 1) * 1e18;
            (, uint192 scale,) = m.seriesState(sid);
            (uint128 strike,,,,) = m.series(sid);
            if (strike != 0 && scale < 1e12) return; // ScaleExhausted guard
            vm.prank(actor);
            liveOffers.push(m.writeAndList(K160, EXP, amt, uint128(uint256(arg) * 1e4)));
        } else if (kind == 1 && preExpiry && liveOffers.length > 0) {
            // buy from a random live offer
            uint256 offerId = liveOffers[arg % liveOffers.length];
            (, , , uint128 remaining) = m.offers(offerId);
            if (remaining == 0) return;
            (, uint192 scale,) = m.seriesState(sid);
            if (scale < 1e12) return;
            uint256 amt = uint256(remaining) * (uint256(arg) % 100 + 1) / 100;
            if (amt == 0) amt = remaining;
            vm.prank(actor);
            m.buy(offerId, amt);
            gSold += amt;
        } else if (kind == 2 && preExpiry) {
            // exercise: fresh price then burn up to holder balance
            address tok = m.seriesToken(sid);
            if (tok == address(0)) return;
            uint256 bal = PlumeSeriesToken(tok).balanceOf(actor);
            if (bal == 0) return;
            _pushPrice(arg);
            uint256 amt = bal * (uint256(arg) % 100 + 1) / 100;
            if (amt == 0) amt = bal;
            vm.prank(actor);
            m.exercise(sid, amt);
            gExercised += amt;
        } else if (kind == 3 && preExpiry) {
            // buyToClose bounded by min(token balance, unassigned outstanding)
            address tok = m.seriesToken(sid);
            if (tok == address(0)) return;
            uint256 bal = PlumeSeriesToken(tok).balanceOf(actor);
            (uint256 unassigned,,) = m.writerState(sid, actor);
            uint256 maxClose = bal < unassigned ? bal : unassigned;
            if (maxClose == 0) return;
            uint256 amt = maxClose * (uint256(arg) % 100 + 1) / 100;
            if (amt == 0) amt = maxClose;
            vm.prank(actor);
            m.buyToClose(sid, amt);
            gClosed += amt;
        } else if (kind == 4) {
            // secondary transfer
            address tok = m.seriesToken(sid);
            if (tok == address(0)) return;
            uint256 bal = PlumeSeriesToken(tok).balanceOf(actor);
            if (bal == 0) return;
            address to = actors[(uint256(arg) + 1) % 4];
            vm.prank(actor);
            PlumeSeriesToken(tok).transfer(to, bal / 2 + 1 > bal ? bal : bal / 2 + 1);
        } else if (kind == 5 && liveOffers.length > 0) {
            // cancel part of an offer (works pre- and post-expiry)
            uint256 offerId = liveOffers[arg % liveOffers.length];
            (address ow,,, uint128 remaining) = m.offers(offerId);
            if (remaining == 0) return;
            uint256 amt = uint256(remaining) * (uint256(arg) % 100 + 1) / 100;
            if (amt == 0) amt = remaining;
            vm.prank(ow);
            m.cancelOffer(offerId, amt);
        } else if (kind == 6) {
            vm.warp(block.timestamp + (uint256(arg) % 12 hours) + 1);
        } else if (kind == 7) {
            (,, uint256 released) = m.writerState(sid, actor);
            if (released == 0) return;
            vm.prank(actor);
            m.reclaim(sid);
        } else {
            _pushPrice(arg);
        }
    }

    function _pushPrice(uint8 arg) internal {
        // $80 .. $590 — crosses K = $160 in both directions
        int256 price = int256(80e8 + uint256(arg) * 2e8);
        feed.pushRound(price);
        if (block.timestamp >= EXP && gSettleHint == 0) gSettleHint = feed.latestId();
    }

    // -------------------------------------------------------------- invariants

    function _checkStepInvariants(PlumeMarket m, MockToken collat, bytes32 sid) internal view {
        address tok = m.seriesToken(sid);
        if (tok != address(0)) {
            assertEq(
                PlumeSeriesToken(tok).totalSupply(),
                gSold - gRedeemed - gExercised - gClosed,
                "CONSERVATION: supply != sold - redeemed - exercised - closed"
            );
        }
        assertEq(collat.balanceOf(address(m)), m.totalLocked(), "collateral leak: balance != totalLocked");
    }

    // ----------------------------------------------------------------- unwind

    function _unwind(PlumeMarket m, MockToken collat, bytes32 sid, uint64 seed) internal {
        (uint128 strike,,,,) = m.series(sid);
        if (strike == 0) return; // nothing ever written this run

        if (block.timestamp < uint256(EXP) + 1) vm.warp(uint256(EXP) + 1);
        if (gSettleHint == 0) {
            feed.pushRound(int256(80e8 + uint256(seed % 256) * 2e8));
            gSettleHint = feed.latestId();
        }
        m.settle(sid, gSettleHint);

        // every holder redeems
        address tok = m.seriesToken(sid);
        if (tok != address(0)) {
            for (uint256 i = 0; i < 4; i++) {
                uint256 bal = PlumeSeriesToken(tok).balanceOf(actors[i]);
                if (bal == 0) continue;
                vm.prank(actors[i]);
                m.redeem(sid, bal);
                gRedeemed += bal;
            }
            assertEq(PlumeSeriesToken(tok).totalSupply(), 0, "all claims redeemed");
        }

        // every offer cancelled
        for (uint256 i = 0; i < liveOffers.length; i++) {
            (address ow,,, uint128 remaining) = m.offers(liveOffers[i]);
            if (remaining == 0) continue;
            vm.prank(ow);
            m.cancelOffer(liveOffers[i], remaining);
        }

        // every writer reclaims
        for (uint256 i = 0; i < 4; i++) {
            vm.prank(actors[i]);
            try m.reclaim(sid) {} catch {} // NothingToReclaim is fine
        }

        // SOLVENCY, proven constructively: every claim above paid without revert.
        // What remains is rounding dust only (each op floors/ceils <= 1 wei).
        assertEq(collat.balanceOf(address(m)), m.totalLocked(), "post-unwind leak");
        assertLe(m.totalLocked(), 200, "vault should hold dust only after full unwind");
    }
}

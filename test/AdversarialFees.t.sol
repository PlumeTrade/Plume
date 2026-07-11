// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PlumeTestBase, PlumeMarket, PlumeSeriesToken} from "./PlumeTestBase.sol";
import {PlumeCall} from "../src/PlumeCall.sol";
import {PlumePut} from "../src/PlumePut.sol";
import {FeeTreasury} from "../src/FeeTreasury.sol";
import {IERC20, AggregatorV3Interface} from "../src/PlumeMarket.sol";
import {MockPLM, MockRouter} from "./Mocks.sol";

/// Stock-token stand-in whose issuer can freeze (blocklist) individual
/// addresses AND wipe/reseize balances — the exact powers the README discloses for
/// USDG and the Robinhood stock tokens. Used to prove the fee-treasury
/// blocklist DoS and the reserved-accounting drift.
contract BlocklistToken {
    string public name = "Blockable Stock Token";
    string public symbol = "BST";
    uint8 public immutable decimals;

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => bool) public blocked;

    constructor(uint8 _decimals) {
        decimals = _decimals;
    }

    function setBlocked(address a, bool b) external {
        blocked[a] = b;
    }

    /// Issuer wipe/seize: reduce a frozen holder's balance out of thin air.
    function seize(address from, uint256 amount) external {
        balanceOf[from] -= amount;
        totalSupply -= amount;
    }

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
    }

    function _move(address from, address to, uint256 amount) internal {
        require(!blocked[from] && !blocked[to], "BLOCKED");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        if (allowance[from][msg.sender] != type(uint256).max) allowance[from][msg.sender] -= amount;
        _move(from, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }
}

/// Adversarial review of the NEW fee system (branch feat/fees). Focus is ONLY
/// on what fees changed; the pre-fee protocol was cleared in Adversarial.t.sol.
///
/// Findings are labelled CONFIRMED-BY-POC (the assertion below reproduces it)
/// or PLAUSIBLE (argued, bounded, treated as accepted-risk documentation).
contract AdversarialFeesTest is PlumeTestBase {
    uint40 internal EXP;

    function setUp() public override {
        super.setUp();
        EXP = uint40(T0 + 16 days); // within MAX_TENOR
    }

    // -----------------------------------------------------------------------
    // FINDING F1 (HIGH, CONFIRMED-BY-POC): a blocklist of the FeeTreasury by
    // the stock-token issuer DoSes EVERY holder exit (exercise + redeem) with
    // settlementFeeBps > 0 across the whole market — the fee _push to the
    // treasury reverts, taking the entire holder payout with it. Escape hatch:
    // feeSetter setFees(_, 0) restores exits (fee==0 skips the treasury push).
    // -----------------------------------------------------------------------

    /// Build a call market whose collateral/underlying is a blockable stock
    /// token, with a live written+bought position. Returns (market, token, sid).
    function _blockableCallMarket(uint16 pBps, uint16 sBps, uint256 amt)
        internal
        returns (PlumeCall c, BlocklistToken bst, bytes32 sid)
    {
        bst = new BlocklistToken(18);
        c = new PlumeCall(
            IERC20(address(bst)), IERC20(address(usdg)), AggregatorV3Interface(address(feed)),
            1_000e18, address(treasury), feeSetter, pBps, sBps
        );
        // writer funds + approves collateral (BST); buyer pays premium in USDG.
        bst.mint(writer, 1_000e18);
        vm.prank(writer);
        bst.approve(address(c), type(uint256).max);
        vm.prank(buyer);
        usdg.approve(address(c), type(uint256).max);

        vm.prank(writer);
        uint256 offerId = c.writeAndList(K160, EXP, amt, 0);
        sid = c.seriesIdFor(K160, EXP);
        vm.prank(buyer);
        c.buy(offerId, amt);
    }

    function test_F1_BlocklistedTreasury_DoSsExercise_EscapeHatchRestores() public {
        (PlumeCall c, BlocklistToken bst, bytes32 sid) = _blockableCallMarket(0, 300, 10e18);

        fresh(200e8); // ITM: p = 0.2e18/opt

        // Issuer freezes the treasury address.
        bst.setBlocked(address(treasury), true);

        // REGRESSION (F1 FIXED): the fee leg is fail-isolated — the holder's
        // exercise SUCCEEDS despite the frozen treasury; the fee escrows.
        uint256 bBefore = bst.balanceOf(buyer);
        vm.prank(buyer);
        c.exercise(sid, 4e18);
        assertEq(bst.balanceOf(buyer) - bBefore, 0.8e18 - 0.024e18, "holder paid 97% as normal");
        assertEq(c.escrowedCollateralFees(), 0.024e18, "3% fee escrowed in-market");
        assertEq(bst.balanceOf(address(treasury)), 0, "frozen treasury received nothing");

        // sweep reverts while still blocked; succeeds after unblock, by anyone
        vm.expectRevert(bytes("BLOCKED"));
        c.sweepEscrowedFees();
        bst.setBlocked(address(treasury), false);
        vm.prank(buyer2); // permissionless
        c.sweepEscrowedFees();
        assertEq(bst.balanceOf(address(treasury)), 0.024e18, "escrow delivered once receivable");
        assertEq(c.escrowedCollateralFees(), 0);
    }

    function test_F1_BlocklistedTreasury_DoSsRedeem_EscapeHatchRestores() public {
        (PlumeCall c, BlocklistToken bst, bytes32 sid) = _blockableCallMarket(0, 300, 10e18);

        // Settle ITM at expiry.
        uint80 hint = settleRound(EXP, 200e8);
        c.settle(sid, hint);

        bst.setBlocked(address(treasury), true);

        // REGRESSION (F1 FIXED): redeem proceeds; fee escrows.
        uint256 bBefore = bst.balanceOf(buyer);
        vm.prank(buyer);
        c.redeem(sid, 10e18);
        assertEq(bst.balanceOf(buyer) - bBefore, 2e18 - 0.06e18, "holder paid 97% despite frozen treasury");
        assertEq(c.escrowedCollateralFees(), 0.06e18, "fee escrowed");
    }

    /// Same DoS on the PREMIUM side: if the treasury is frozen on the premium
    /// token, buy() reverts (the premium fee _pullTo the treasury fails).
    /// Escape hatch: setFees(0, _).
    function test_F1b_BlocklistedTreasury_DoSsBuy_PremiumSide() public {
        // Here the blockable token is the QUOTE/premium currency.
        BlocklistToken bq = new BlocklistToken(6);
        PlumeCall c = new PlumeCall(
            IERC20(address(nvda)), IERC20(address(bq)), AggregatorV3Interface(address(feed)),
            1_000e18, address(treasury), feeSetter, 100, 0
        );
        vm.prank(writer);
        nvda.approve(address(c), type(uint256).max);
        bq.mint(buyer, 1_000e6);
        vm.prank(buyer);
        bq.approve(address(c), type(uint256).max);

        vm.prank(writer);
        uint256 offerId = c.writeAndList(K160, EXP, 1e18, 100e6); // premium $100/opt

        bq.setBlocked(address(treasury), true);

        // REGRESSION (F1 FIXED): buy proceeds; buyer still pays the full
        // listed total; the fee is collected into in-market escrow.
        vm.prank(buyer);
        c.buy(offerId, 1e18);
        assertEq(bq.balanceOf(writer), 99e6, "writer gets 99% as normal");
        assertEq(bq.balanceOf(buyer), 1_000e6 - 100e6, "buyer paid the listed total");
        assertEq(c.escrowedQuoteFees(), 1e6, "premium fee escrowed");
        assertEq(bq.balanceOf(address(c)), 1e6, "escrow physically held by the market");

        bq.setBlocked(address(treasury), false);
        c.sweepEscrowedFees();
        assertEq(bq.balanceOf(address(treasury)), 1e6, "swept once receivable");
    }

    // -----------------------------------------------------------------------
    // F2 (DID-NOT-BREAK): fee-neutrality survives a rate change MID-LIFECYCLE.
    // The writer's collateral proceeds are byte-identical to the zero-fee run
    // even when feeSetter flips rates between the holder's exercise and redeem.
    // (Existing Fees.t.sol only tests fixed rates.)
    // -----------------------------------------------------------------------

    function test_F2_FeeNeutrality_RatesChangeMidLifecycle() public {
        uint256 wZero = _writerProceeds_zeroFee();
        uint256 wFlip = _writerProceeds_rateFlipping();
        assertEq(wFlip, wZero, "writer proceeds must be independent of any fee-rate path");
    }

    function _writerProceeds_zeroFee() internal returns (uint256) {
        uint256 snap = vm.snapshotState();
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 10e18, 0);
        buyAll(callMkt, buyer, offerId, 10e18);
        fresh(200e8);
        vm.prank(buyer);
        callMkt.exercise(sid, 4e18);
        uint256 before = nvda.balanceOf(writer);
        vm.prank(writer);
        callMkt.reclaim(sid);
        uint80 hint = settleRound(EXP, 180e8);
        callMkt.settle(sid, hint);
        vm.prank(buyer);
        callMkt.redeem(sid, 6e18);
        vm.prank(writer);
        callMkt.reclaim(sid);
        uint256 got = nvda.balanceOf(writer) - before;
        vm.revertToState(snap);
        return got;
    }

    function _writerProceeds_rateFlipping() internal returns (uint256) {
        uint256 snap = vm.snapshotState();
        (PlumeCall c,) = newFeeMarkets(100, 300);
        (uint256 offerId, bytes32 sid) = writeList(c, writer, K160, EXP, 10e18, 0);
        buyAll(c, buyer, offerId, 10e18);

        vm.prank(feeSetter);
        c.setFees(500, 1000); // cap before exercise
        fresh(200e8);
        vm.prank(buyer);
        c.exercise(sid, 4e18);

        uint256 before = nvda.balanceOf(writer);
        vm.prank(writer);
        c.reclaim(sid);

        vm.prank(feeSetter);
        c.setFees(0, 0); // flip to zero mid-lifecycle
        uint80 hint = settleRound(EXP, 180e8);
        c.settle(sid, hint);
        vm.prank(feeSetter);
        c.setFees(250, 700); // and again before redeem
        vm.prank(buyer);
        c.redeem(sid, 6e18);
        vm.prank(writer);
        c.reclaim(sid);
        uint256 got = nvda.balanceOf(writer) - before;
        vm.revertToState(snap);
        return got;
    }

    // -----------------------------------------------------------------------
    // F3 (LOW, CONFIRMED-BY-POC): buybackAndBurn burns the treasury's ENTIRE
    // PLM balance (got = balanceOf(this)), so any PLM donated to the treasury
    // is burned too and the BoughtBackAndBurned event over-reports plmBurned
    // vs the actual swap output. No fund loss (donor voluntarily burns), but
    // the event/accounting is misleading and reserved[] is unaffected.
    // -----------------------------------------------------------------------

    function test_F3_DonatedPLM_IsBurnedAndInflatesEvent() public {
        MockRouter router = new MockRouter(2e18); // 2 PLM per 1e18 input wei
        plm.transfer(address(router), 1_000_000e18);
        // Attacker/benefactor donates PLM straight to the treasury.
        plm.transfer(address(treasury), 5e18);

        usdg.mint(address(treasury), 1000e6);
        vm.prank(feeSetter);
        treasury.distribute(address(usdg)); // reserves 500e6

        address[] memory path = new address[](2);
        path[0] = address(usdg);
        path[1] = address(plm);

        uint256 supplyBefore = plm.totalSupply();
        vm.prank(feeSetter);
        treasury.buybackAndBurn(address(usdg), 100e6, 0, path, address(router));

        uint256 swapOut = uint256(100e6) * 2e18 / 1e18; // 200e18 actually from the swap
        uint256 burned = supplyBefore - plm.totalSupply();
        assertEq(burned, swapOut + 5e18, "donated PLM is burned on top of the swap output");
        // The event's plmBurned == got == swapOut + donation, over-reporting the
        // effectiveness of this specific buyback by the donated amount.
    }

    // -----------------------------------------------------------------------
    // F4 (LOW, CONFIRMED-BY-POC): reserved[] is a nominal ledger; if the
    // treasury's real balance of a token drops BELOW reserved[token] (issuer
    // wipe/seize, a reverse-split uiMultiplier change on a held stock token, or
    // a fee-on-transfer token), distribute() reverts on the unchecked
    // `balanceOf - reserved` subtraction and is bricked for that token until
    // the balance recovers. Operator-only impact; no user funds at risk.
    // -----------------------------------------------------------------------

    function test_F4_BalanceBelowReserved_BricksDistribute() public {
        BlocklistToken bst = new BlocklistToken(18);
        FeeTreasury t = new FeeTreasury(revenueWallet, address(plm), feeSetter, 5000, false);

        bst.mint(address(t), 1000e18);
        vm.prank(feeSetter);
        t.distribute(address(bst)); // reserves 500e18, sends 500e18 to revenue
        assertEq(t.reserved(address(bst)), 500e18);
        // balance now == 500e18 == reserved.

        // Issuer wipes 100e18 from the treasury (or a reverse split shrinks it).
        bst.seize(address(t), 100e18); // balance 400e18 < reserved 500e18

        // REGRESSION (F4 FIXED): the shortfall clamps to zero available and
        // reports BelowMinDistribution instead of bricking on underflow.
        vm.prank(feeSetter);
        vm.expectRevert(FeeTreasury.BelowMinDistribution.selector);
        t.distribute(address(bst));

        // New fees arriving later make distribute work again on the excess.
        bst.mint(address(t), 200e18); // balance 600e18, reserved 500e18
        vm.prank(feeSetter);
        t.distribute(address(bst)); // splits the 100e18 excess
        assertEq(t.reserved(address(bst)), 550e18);
    }

    // -----------------------------------------------------------------------
    // F5 (DID-NOT-BREAK): conservation (balance == totalLocked) holds at every
    // step at the WORST-CASE cap rates 500/1000, and the fee split is exact:
    // holderPayout + treasuryFee == released collateral, writer untouched.
    // -----------------------------------------------------------------------

    function test_F5_ConservationAndExactSplit_AtCapRates() public {
        (PlumeCall c,) = newFeeMarkets(500, 1000);
        (uint256 offerId, bytes32 sid) = writeList(c, writer, K160, EXP, 10e18, 5e6);
        buyAll(c, buyer, offerId, 10e18);
        assertEq(nvda.balanceOf(address(c)), c.totalLocked(), "step: locked==balance after buy");

        fresh(200e8); // p = 0.2e18/opt -> 4e18 payout on 20 options... on 10 -> 2e18
        uint256 tBefore = nvda.balanceOf(address(treasury));
        uint256 hBefore = nvda.balanceOf(buyer);
        uint256 lockedBefore = c.totalLocked();
        vm.prank(buyer);
        c.exercise(sid, 10e18);
        uint256 released = lockedBefore - c.totalLocked(); // full pre-fee payout
        uint256 fee = nvda.balanceOf(address(treasury)) - tBefore;
        uint256 holderGot = nvda.balanceOf(buyer) - hBefore;

        assertEq(released, 2e18, "full formula payout released from vault");
        assertEq(fee, 0.2e18, "treasury takes exactly 10%");
        assertEq(holderGot, 1.8e18, "holder keeps 90%");
        assertEq(fee + holderGot, released, "split is exact, no dust escapes");
        assertEq(nvda.balanceOf(address(c)), c.totalLocked(), "step: locked==balance after exercise");

        // writer reclaims: proceeds computed on FULL pre-fee release, fee-agnostic
        vm.prank(writer);
        c.reclaim(sid);
        assertEq(nvda.balanceOf(writer), 1_000e18 - 10e18 + (10e18 - 2e18), "writer sees pre-fee release only");
        assertEq(nvda.balanceOf(address(c)), c.totalLocked(), "step: locked==balance after reclaim");
    }

    // -----------------------------------------------------------------------
    // F6 (DID-NOT-BREAK): buyToClose is feeless even at cap rates — a writer
    // closing their own outstanding pays nothing to the treasury.
    // -----------------------------------------------------------------------

    function test_F6_BuyToClose_IsFeeless_AtCapRates() public {
        (PlumeCall c,) = newFeeMarkets(500, 1000);
        (uint256 offerId, bytes32 sid) = writeList(c, writer, K160, EXP, 10e18, 0);
        buyAll(c, buyer, offerId, 10e18);
        // buyer sells 4 options back to the writer on secondary
        address tok = c.seriesToken(sid);
        vm.prank(buyer);
        PlumeSeriesToken(tok).transfer(writer, 4e18);

        uint256 tBefore = nvda.balanceOf(address(treasury));
        uint256 wBefore = nvda.balanceOf(writer);
        vm.prank(writer);
        c.buyToClose(sid, 4e18);
        assertEq(nvda.balanceOf(address(treasury)) - tBefore, 0, "buyToClose pays NO fee");
        assertEq(nvda.balanceOf(writer) - wBefore, 4e18, "writer gets full collateral back");
    }

    // -----------------------------------------------------------------------
    // F7 (PLAUSIBLE / within trust model, quantified): feeSetter can front-run
    // a holder's exercise/redeem and raise settlementFeeBps up to the 10% cap.
    // There is no min-payout (slippage) guard on exercise/redeem, so the holder
    // eats up to the cap. Max harm is bounded by the immutable cap — matches the
    // documented trust model. Quantified here as the max extractable slice.
    // -----------------------------------------------------------------------

    function test_F7_FeeSetterFrontrun_BoundedByCap() public {
        (PlumeCall c,) = newFeeMarkets(0, 300); // holder expects 3%
        (uint256 offerId, bytes32 sid) = writeList(c, writer, K160, EXP, 10e18, 0);
        buyAll(c, buyer, offerId, 10e18);
        fresh(200e8); // 2e18 payout at 0% fee

        // feeSetter front-runs to the cap.
        vm.prank(feeSetter);
        c.setFees(0, 1000);

        uint256 hBefore = nvda.balanceOf(buyer);
        vm.prank(buyer);
        c.exercise(sid, 10e18);
        uint256 got = nvda.balanceOf(buyer) - hBefore;

        // Holder expected 1.94e18 (97%); got 1.8e18 (90%) — extra 0.14e18 taken.
        assertEq(got, 1.8e18, "holder docked at the 10% cap");
        // But NEVER beyond the immutable cap: harm <= 10% of the full payout.
        uint256 fullPayout = 2e18;
        uint256 maxHarm = fullPayout * uint256(c.MAX_SETTLEMENT_FEE_BPS()) / 10_000;
        assertGe(got, fullPayout - maxHarm, "cannot exceed the hard cap");
    }

    // -----------------------------------------------------------------------
    // F8 (DID-NOT-BREAK): zero-payout (OTM) exercise with fees ON touches
    // neither the treasury nor reverts — _pushPayoutMinusFee returns early.
    // -----------------------------------------------------------------------

    function test_F8_ZeroPayoutExercise_NoFeeNoRevert() public {
        (PlumeCall c,) = newFeeMarkets(0, 1000);
        (uint256 offerId, bytes32 sid) = writeList(c, writer, K160, EXP, 5e18, 0);
        buyAll(c, buyer, offerId, 5e18);
        fresh(150e8); // OTM: S < K -> payout 0

        uint256 tBefore = nvda.balanceOf(address(treasury));
        vm.prank(buyer);
        c.exercise(sid, 5e18); // no revert
        assertEq(nvda.balanceOf(address(treasury)) - tBefore, 0, "no fee on zero payout");
    }

    // -----------------------------------------------------------------------
    // F9 (DID-NOT-BREAK): repeated tiny redeems vs one big redeem — fee dust
    // only ever favors the holder/vault, never the writer, and never breaks
    // conservation. Confirms no fee-dust drain across split redemptions.
    // -----------------------------------------------------------------------

    function test_F9_FeeDust_RepeatedRedeemsFavorHolder() public {
        (PlumeCall big,) = newFeeMarkets(0, 300);
        (PlumeCall small,) = newFeeMarkets(0, 300);

        // Identical positions; settle at a price that yields odd payout wei.
        (uint256 o1, bytes32 s1) = writeList(big, writer, K160, EXP, 10e18, 0);
        buyAll(big, buyer, o1, 10e18);
        (uint256 o2, bytes32 s2) = writeList(small, writer, K160, EXP, 10e18, 0);
        buyAll(small, buyer, o2, 10e18);

        uint80 h1 = settleRound(EXP, 173e8); // p = floor((173-160)e8 * 1e18 / 173e8)
        big.settle(s1, h1);
        small.settle(s2, feed.latestId());

        uint256 hb0 = nvda.balanceOf(buyer);
        vm.prank(buyer);
        big.redeem(s1, 10e18); // one big redeem
        uint256 bigHolder = nvda.balanceOf(buyer) - hb0;

        uint256 hs0 = nvda.balanceOf(buyer);
        for (uint256 i = 0; i < 10; i++) {
            vm.prank(buyer);
            small.redeem(s2, 1e18); // ten tiny redeems
        }
        uint256 smallHolder = nvda.balanceOf(buyer) - hs0;

        // Tiny redeems floor the fee ten separate times -> holder keeps >= as
        // much; the treasury never extracts more than the single-shot case.
        assertGe(smallHolder, bigHolder, "fee dust never drains the holder via splitting");
        assertEq(nvda.balanceOf(address(big)), big.totalLocked(), "big: conservation");
        assertEq(nvda.balanceOf(address(small)), small.totalLocked(), "small: conservation");
    }
}

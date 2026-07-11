// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PlumeTestBase, PlumeMarket, PlumeSeriesToken} from "./PlumeTestBase.sol";
import {PlumeCall} from "../src/PlumeCall.sol";
import {IERC20, AggregatorV3Interface} from "../src/PlumeMarket.sol";
import {MockToken, MockFeed} from "./Mocks.sol";

/// A quote/underlying token that re-enters the market on transfer, modeling the
/// upgradeable regulated tokens that "could add hooks" (task item 3).
contract ReentrantToken {
    string public name = "Reentrant";
    string public symbol = "RE";
    uint8 public immutable decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    address public target; // market to attack
    bytes public payload; // reentrant call
    bool public armed;

    constructor(uint8 d) {
        decimals = d;
    }

    function mint(address to, uint256 a) external {
        totalSupply += a;
        balanceOf[to] += a;
    }

    function arm(address t, bytes calldata p) external {
        target = t;
        payload = p;
        armed = true;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function _maybeReenter() internal {
        if (armed) {
            armed = false;
            (bool ok, bytes memory ret) = target.call(payload);
            // bubble the revert so the test can see the guard fired
            if (!ok) {
                assembly {
                    revert(add(ret, 0x20), mload(ret))
                }
            }
        }
    }

    function transfer(address to, uint256 a) external returns (bool) {
        balanceOf[msg.sender] -= a;
        balanceOf[to] += a;
        _maybeReenter();
        return true;
    }

    function transferFrom(address from, address to, uint256 a) external returns (bool) {
        if (allowance[from][msg.sender] != type(uint256).max) allowance[from][msg.sender] -= a;
        balanceOf[from] -= a;
        balanceOf[to] += a;
        _maybeReenter();
        return true;
    }
}

/// Adversarial security review PoCs.
/// Each test documents an attack hypothesis; a PASS means the demonstrated
/// behavior is what the assertions claim (the exploit/observation reproduces).
contract AdversarialTest is PlumeTestBase {
    uint40 internal EXP;

    function setUp() public override {
        super.setUp();
        EXP = uint40(1784246400); // 2026-07-17
    }

    // =====================================================================
    // FINDING 1 (HIGH): settleWorthlessFallback zeroes ITM holders even
    // though a VALID settlement round exists, whenever the feed's LATEST
    // round happens to carry answer <= 0. The guard only checks the latest
    // round's answer, not whether ANY valid post-expiry round exists.
    // Protocol rule: fallback is "only for feed produced no valid round within grace".
    // =====================================================================
    function test_F1_Fixed_FallbackBlockedWhenValidRoundExists() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 5e18, 3e6);
        buyAll(callMkt, buyer, offerId, 5e18);

        // A perfectly valid, deeply-ITM settlement round is published at expiry.
        // settle(sid, validHint) here would pay holders 40/200 = 0.2 NVDA/option.
        vm.warp(uint256(EXP) + 60);
        feed.pushRound(200e8);
        uint80 validHint = feed.latestId();
        // sanity: a normal settle at this round WOULD pay holders (checked via snapshot)
        uint256 snap = vm.snapshotState();
        callMkt.settle(sid, validHint);
        (,,, uint128 fairPayout,) = callMkt.series(sid);
        assertGt(fairPayout, 0, "valid round pays ITM holders");
        vm.revertToState(snap);

        // Grace elapses. Then the feed prints a bad round (answer <= 0) as its
        // LATEST round -- a documented real feed behavior (the contract rejects answer<=0).
        vm.warp(uint256(EXP) + 24 hours + 1);
        feed.pushRound(0); // latest round now has answer == 0

        // REGRESSION (F1 FIXED): a writer racing the keeper can no longer use
        // the bad latest print to fire the fallback — ANY post-expiry round
        // (valid or not) proves the feed is alive, so the fallback reverts.
        vm.prank(writer);
        vm.expectRevert(PlumeMarket.FeedHasFreshRound.selector);
        callMkt.settleWorthlessFallback(sid);

        // The legitimate round-bound settle still pays holders.
        callMkt.settle(sid, validHint);
        vm.prank(buyer);
        callMkt.redeem(sid, 5e18);
        assertEq(nvda.balanceOf(buyer), 1_000e18 + 1e18, "holders paid 5 x 0.2 despite the bad latest print");
    }

    // Same bug via a NEGATIVE latest print.
    function test_F1b_Fixed_FallbackBlockedOnNegativeLatestPrint() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 2e18, 1e6);
        buyAll(callMkt, buyer, offerId, 2e18);

        vm.warp(uint256(EXP) + 60);
        feed.pushRound(300e8); // valid, ITM
        vm.warp(uint256(EXP) + 24 hours + 1);
        feed.pushRoundWithTime(-5, block.timestamp); // bad negative latest

        // REGRESSION (F1 FIXED): negative latest print no longer unlocks the fallback.
        vm.prank(writer);
        vm.expectRevert(PlumeMarket.FeedHasFreshRound.selector);
        callMkt.settleWorthlessFallback(sid);
    }

    // PROBE: once fallback lands, settle() is locked out -> holders can't recover.
    function test_F1c_Fixed_SettleNeverLockedOutByFallback() public {
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 1e18, 1e6);
        buyAll(callMkt, buyer, offerId, 1e18);

        vm.warp(uint256(EXP) + 60);
        feed.pushRound(200e8);
        uint80 validHint = feed.latestId();
        vm.warp(uint256(EXP) + 24 hours + 1);
        feed.pushRound(0);

        // REGRESSION (F1 FIXED): fallback blocked, so settle() can never be
        // locked out by it while a valid round exists — even long after grace.
        vm.prank(writer);
        vm.expectRevert(PlumeMarket.FeedHasFreshRound.selector);
        callMkt.settleWorthlessFallback(sid);

        callMkt.settle(sid, validHint); // holders always recoverable
        (,,, uint128 p,) = callMkt.series(sid);
        assertGt(p, 0);
    }

    // =====================================================================
    // FINDING 2 (MED): ScaleExhausted lockout via one deep-ratio exercise.
    // A single holder exercising almost the whole outstanding (leaving dust)
    // collapses `scale` below SCALE_FLOOR, permanently bricking NEW writes and
    // buys for that (strike, expiry) series. Griefer only needs to own the
    // options once. We confirm existing writers/holders can still exit (so it
    // is a new-listing DoS, not fund loss) but the series is dead for others.
    // =====================================================================
    function test_F2_ScaleExhaustedLockout_BricksSeriesForNewWriters() public {
        // 1000 options (= cap) written and fully bought.
        (uint256 offerId, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 1000e18, 1e6);
        buyAll(callMkt, buyer, offerId, 1000e18);

        // ONE exercise leaving a single wei of outstanding collapses scale.
        fresh(200e8);
        vm.prank(buyer);
        callMkt.exercise(sid, 1000e18 - 1);

        (, uint192 scale,) = callMkt.seriesState(sid);
        assertLt(uint256(scale), 1e12, "scale below SCALE_FLOOR after one exercise");

        // New writers are now locked out of this exact series forever.
        vm.prank(writer2);
        vm.expectRevert(PlumeMarket.ScaleExhausted.selector);
        callMkt.writeAndList(K160, EXP, 1e18, 1e6);

        // Even the option's own holders can't grow the book via a fresh offer/buy.
        // (A cancel+rewrite by the original writer is also blocked.)
        // But existing participants can still unwind cleanly => not fund loss:
        uint80 hint = settleRound(EXP, 150e8); // OTM at expiry
        callMkt.settle(sid, hint);
        vm.prank(buyer);
        callMkt.redeem(sid, 1); // last wei of outstanding
        vm.prank(writer);
        callMkt.reclaim(sid);
        assertLe(nvda.balanceOf(address(callMkt)), 3, "series unwinds to dust; no funds bricked");
    }

    // =====================================================================
    // PROBE (F3): try to drive scale to EXACTLY 0 while outstanding > 0.
    // If reachable, writer reclaim of the still-open shares computes 0 (open =
    // shares*0/RAY) and their collateral is bricked. Within maxCollateral the
    // largest O keeps scaleAfter > 0, so we document reachability empirically.
    // =====================================================================
    function test_F3_TryForceScaleZeroWithOutstanding() public {
        // putMkt allows the most options under its cap (strikeInQuote = 160e6).
        // maxOptions = 10_000_000e6 / 160e6 = 62500 options.
        uint256 bigOpts = 62500e18;
        (uint256 offerId, bytes32 sid) = writeList(putMkt, writer, K160, EXP, bigOpts, 1e6);
        buyAll(putMkt, buyer, offerId, bigOpts);

        fresh(130e8);
        vm.prank(buyer);
        putMkt.exercise(sid, bigOpts - 1); // leave 1 wei

        (, uint192 scale,) = putMkt.seriesState(sid);
        // Empirical: scaleAfter = mulDiv(RAY, 1, 62500e18) ~= 16000 > 0.
        emit log_named_uint("scale after max-ratio exercise (put)", uint256(scale));
        assertGt(uint256(scale), 0, "within cap, scale cannot reach exactly 0 in one step");
    }

    // =====================================================================
    // FINDING 4 probe: solvency under many deep-ratio exercises at wildly
    // varying (adversarial) prices with multiple writers, then full unwind.
    // Stresses the scale-floor over-count telescoping the fuzz never reaches
    // (its exercises are bounded percentages of small balances).
    // =====================================================================
    function test_F4_ExtremeRatioExercises_StaySolvent() public {
        (uint256 o1, bytes32 sid) = writeList(callMkt, writer, K160, EXP, 400e18, 1e6);
        (uint256 o2,) = writeList(callMkt, writer2, K160, EXP, 400e18, 1e6);
        buyAll(callMkt, buyer, o1, 400e18);
        buyAll(callMkt, buyer2, o2, 400e18); // 800 outstanding, split across two writers

        // buyer2 sends some to buyer so holders are mixed
        PlumeSeriesToken tok = tokenOf(callMkt, sid);
        vm.prank(buyer2);
        tok.transfer(buyer, 100e18);

        int256[5] memory prices = [int256(500e8), 161e8, 1_000_000e8, 200e8, 3_000e8];
        uint256 pi;
        // Repeatedly exercise ~99% of the current holder balance at jumpy prices.
        for (uint256 i = 0; i < 5; i++) {
            (, uint192 sc,) = callMkt.seriesState(sid);
            if (uint256(sc) < 1e6) break; // once near-exhausted, stop (buys already blocked)
            fresh(prices[pi % 5]);
            pi++;
            uint256 bal = tok.balanceOf(buyer);
            if (bal < 2) break;
            uint256 amt = bal * 99 / 100;
            if (amt == 0) amt = 1;
            vm.prank(buyer);
            callMkt.exercise(sid, amt);
        }

        // Settle the remainder and let EVERYONE exit. No revert => solvent.
        uint80 hint = settleRound(EXP, 250e8);
        callMkt.settle(sid, hint);
        for (uint256 i = 0; i < 4; i++) {
            address a = [writer, writer2, buyer, buyer2][i];
            uint256 bal = tok.balanceOf(a);
            if (bal > 0) {
                vm.prank(a);
                callMkt.redeem(sid, bal);
            }
            vm.prank(a);
            try callMkt.reclaim(sid) {} catch {}
        }
        assertEq(nvda.balanceOf(address(callMkt)), callMkt.totalLocked(), "balance tracks totalLocked");
        emit log_named_uint("residual totalLocked (dust)", callMkt.totalLocked());
        assertLe(callMkt.totalLocked(), 1e12, "only bounded dust remains after full unwind");
    }

    // =====================================================================
    // FINDING 3b (LOW/INFO): scale CAN be floored to exactly 0 with
    // outstanding > 0 in a permissionless market with a very large cap
    // (the factory accepts any maxCollateral). We prove reachability and
    // check whether solvency / the leftover holder survive. Result: the
    // ceil on `consumed` keeps the vault solvent; the trapped-open holder is
    // shortchanged only at sub-wei scale. Documented as latent.
    // =====================================================================
    function test_F3b_Fixed_ScaleZeroWithOutstandingReverts() public {
        // Permissionless market with an astronomically large cap.
        MockToken u = new MockToken("Big", "BIG", 18);
        MockFeed f = new MockFeed(8);
        f.pushRound(150e8);
        PlumeCall big = new PlumeCall(
            IERC20(address(u)), IERC20(address(usdg)), AggregatorV3Interface(address(f)), type(uint256).max, address(treasury), feeSetter, 0, 0
        );

        uint256 O = 2e27; // 2e9 options; needs O > RAY (1e27) to floor scale to 0
        u.mint(writer, O);
        vm.prank(writer);
        u.approve(address(big), type(uint256).max);
        vm.prank(writer);
        uint256 offerId = big.writeAndList(K160, EXP, O, 0);
        bytes32 sid = big.seriesIdFor(K160, EXP);
        vm.prank(buyer);
        big.buy(offerId, O);

        // REGRESSION (F3 GUARDED): an exercise that would floor scale to 0
        // while options remain outstanding now reverts; exercising the FULL
        // amount (epoch roll) remains allowed.
        f.pushRound(200e8);
        vm.prank(buyer);
        vm.expectRevert(PlumeMarket.BadAmount.selector);
        big.exercise(sid, O - 1);

        vm.prank(buyer);
        big.exercise(sid, O); // full exercise -> clean epoch roll
        (uint64 epoch,,) = big.seriesState(sid);
        assertEq(epoch, 1);
        assertEq(u.balanceOf(address(big)), big.totalLocked(), "no leak");
    }

    // =====================================================================
    // FINDING 5 probe (defensive): confirm the nonReentrant guard actually
    // blocks a token-callback reentry. underlying/quote are upgradeable
    // regulated tokens that could add transfer hooks (task item 3). A market
    // built on such a token must not be reenterable. We attack `redeem`
    // re-entering `reclaim` during the payout transfer.
    // =====================================================================
    function test_F5_ReentrancyGuardHoldsOnPayout() public {
        ReentrantToken rt = new ReentrantToken(18); // underlying with a transfer hook
        MockFeed f = new MockFeed(8);
        f.pushRound(150e8);
        PlumeCall m = new PlumeCall(
            IERC20(address(rt)), IERC20(address(usdg)), AggregatorV3Interface(address(f)), type(uint256).max, address(treasury), feeSetter, 0, 0
        );

        rt.mint(writer, 10e18);
        vm.prank(writer);
        rt.approve(address(m), type(uint256).max);
        vm.prank(writer);
        uint256 offerId = m.writeAndList(K160, EXP, 5e18, 0);
        bytes32 sid = m.seriesIdFor(K160, EXP);
        vm.prank(buyer);
        m.buy(offerId, 5e18);

        uint80 hint = settleRoundOn(f, EXP, 200e8);
        m.settle(sid, hint);

        // Arm the token so that when redeem() pays out (rt.transfer), it tries
        // to re-enter reclaim() on the same market.
        rt.arm(address(m), abi.encodeWithSelector(m.reclaim.selector, sid));

        vm.prank(buyer);
        vm.expectRevert(PlumeMarket.Reentrancy.selector);
        m.redeem(sid, 5e18);
    }

    // settleRound helper bound to an arbitrary feed instance.
    function settleRoundOn(MockFeed f, uint40 expiry, int256 price) internal returns (uint80) {
        if (block.timestamp < uint256(expiry) + 60) vm.warp(uint256(expiry) + 60);
        f.pushRound(price);
        return f.latestId();
    }
}

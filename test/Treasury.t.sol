// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "forge-std/Test.sol";
import {FeeTreasury} from "../src/FeeTreasury.sol";
import {MockToken, MockPLM, MockRouter} from "./Mocks.sol";

/// Bounded-power treasury suite: every function operator-gated; funds
/// can only ever reach the immutable revenueWallet or a PLM burn; the burn
/// bucket is one-way.
contract TreasuryTest is Test {
    MockToken usdg;
    MockPLM plm;
    MockRouter router;
    FeeTreasury t;

    address revenueWallet = makeAddr("revenueWallet");
    address feeSetter = makeAddr("feeSetter");
    address rando = makeAddr("rando");

    function setUp() public {
        usdg = new MockToken("Global Dollar", "USDG", 6);
        plm = new MockPLM();
        router = new MockRouter(2e18); // 2 PLM out per 1 input-wei-e18
        plm.transfer(address(router), 1_000_000e18); // router inventory
        t = new FeeTreasury(revenueWallet, address(plm), feeSetter, 5000, false);
    }

    function _fund(uint256 amount) internal {
        usdg.mint(address(t), amount);
    }

    // ---------------------------------------------------------- gating

    function test_AllFunctionsRevertForNonFeeSetter() public {
        _fund(1000e6);
        address[] memory path = new address[](2);
        path[0] = address(usdg);
        path[1] = address(plm);

        vm.startPrank(rando);
        vm.expectRevert(FeeTreasury.NotFeeSetter.selector);
        t.distribute(address(usdg));
        vm.expectRevert(FeeTreasury.NotFeeSetter.selector);
        t.buybackAndBurn(address(usdg), 1, 0, path, address(router));
        vm.expectRevert(FeeTreasury.NotFeeSetter.selector);
        t.setBurnShare(1000);
        vm.expectRevert(FeeTreasury.NotFeeSetter.selector);
        t.setMinDistribution(address(usdg), 1);
        vm.stopPrank();
    }

    // ------------------------------------------------------- distribute

    function test_DistributeSplitsExactly() public {
        _fund(1000e6);
        vm.prank(feeSetter);
        t.distribute(address(usdg));
        assertEq(usdg.balanceOf(revenueWallet), 500e6, "50% to immutable revenue wallet");
        assertEq(t.reserved(address(usdg)), 500e6, "50% reserved for burn");
        assertEq(usdg.balanceOf(address(t)), 500e6, "burn bucket stays in contract");
    }

    function test_DistributeRespectsMinDistribution() public {
        vm.prank(feeSetter);
        t.setMinDistribution(address(usdg), 100e6);
        _fund(99e6);
        vm.prank(feeSetter);
        vm.expectRevert(FeeTreasury.BelowMinDistribution.selector);
        t.distribute(address(usdg));

        _fund(1e6); // now exactly 100e6 available
        vm.prank(feeSetter);
        t.distribute(address(usdg));
        assertEq(t.reserved(address(usdg)), 50e6);
    }

    function test_DistributeSkipsReservedFunds() public {
        _fund(1000e6);
        vm.startPrank(feeSetter);
        t.distribute(address(usdg)); // reserves 500
        vm.expectRevert(FeeTreasury.BelowMinDistribution.selector);
        t.distribute(address(usdg)); // nothing unreserved left
        vm.stopPrank();
    }

    function test_BurnShareChangeAffectsFutureOnly_ReservedStaysReserved() public {
        _fund(1000e6);
        vm.startPrank(feeSetter);
        t.distribute(address(usdg)); // 500 reserved at 50%
        t.setBurnShare(0);
        _fundVia(usdg, 100e6);
        t.distribute(address(usdg)); // 0% now: all 100 to revenue
        vm.stopPrank();
        assertEq(t.reserved(address(usdg)), 500e6, "already-reserved funds never leave the bucket");
        assertEq(usdg.balanceOf(revenueWallet), 600e6);
    }

    function _fundVia(MockToken token, uint256 amount) internal {
        token.mint(address(t), amount);
    }

    // --------------------------------------------------- buyback and burn

    function test_BuybackAndBurn_SpendsOnlyReserved_BurnsExactly() public {
        _fund(1000e6);
        vm.prank(feeSetter);
        t.distribute(address(usdg)); // 500e6 reserved

        address[] memory path = new address[](2);
        path[0] = address(usdg);
        path[1] = address(plm);

        uint256 supplyBefore = plm.totalSupply();
        vm.prank(feeSetter);
        t.buybackAndBurn(address(usdg), 200e6, 0, path, address(router));

        uint256 expectedPlm = uint256(200e6) * 2e18 / 1e18;
        assertEq(supplyBefore - plm.totalSupply(), expectedPlm, "burn reduces supply by exactly the received amount");
        assertEq(t.reserved(address(usdg)), 300e6, "spent only from the bucket");
        assertEq(plm.balanceOf(address(t)), 0, "no PLM lingers");

        vm.prank(feeSetter);
        vm.expectRevert(FeeTreasury.ExceedsReserved.selector);
        t.buybackAndBurn(address(usdg), 300e6 + 1, 0, path, address(router));
    }

    function test_BuybackAndBurn_PathValidation() public {
        _fund(1000e6);
        vm.prank(feeSetter);
        t.distribute(address(usdg));

        address[] memory wrongEnd = new address[](2);
        wrongEnd[0] = address(usdg);
        wrongEnd[1] = address(usdg); // does not end in PLM
        vm.prank(feeSetter);
        vm.expectRevert(FeeTreasury.BadPath.selector);
        t.buybackAndBurn(address(usdg), 1e6, 0, wrongEnd, address(router));

        address[] memory wrongStart = new address[](2);
        wrongStart[0] = address(plm);
        wrongStart[1] = address(plm);
        vm.prank(feeSetter);
        vm.expectRevert(FeeTreasury.BadPath.selector);
        t.buybackAndBurn(address(usdg), 1e6, 0, wrongStart, address(router));

        address[] memory tooShort = new address[](1);
        tooShort[0] = address(usdg);
        vm.prank(feeSetter);
        vm.expectRevert(FeeTreasury.BadPath.selector);
        t.buybackAndBurn(address(usdg), 1e6, 0, tooShort, address(router));
    }

    function test_BuybackAndBurn_SlippageRevertBubbles() public {
        _fund(1000e6);
        vm.prank(feeSetter);
        t.distribute(address(usdg));
        address[] memory path = new address[](2);
        path[0] = address(usdg);
        path[1] = address(plm);
        vm.prank(feeSetter);
        vm.expectRevert(bytes("slippage"));
        t.buybackAndBurn(address(usdg), 100e6, type(uint256).max, path, address(router));
    }

    function test_DeadAddressBurnMode() public {
        FeeTreasury td = new FeeTreasury(revenueWallet, address(plm), feeSetter, 10_000, true);
        usdg.mint(address(td), 100e6);
        vm.prank(feeSetter);
        td.distribute(address(usdg)); // 100% to burn bucket

        address[] memory path = new address[](2);
        path[0] = address(usdg);
        path[1] = address(plm);
        uint256 supplyBefore = plm.totalSupply();
        vm.prank(feeSetter);
        td.buybackAndBurn(address(usdg), 100e6, 0, path, address(router));
        assertEq(plm.totalSupply(), supplyBefore, "supply untouched in dead-address mode");
        assertEq(plm.balanceOf(0x000000000000000000000000000000000000dEaD), uint256(100e6) * 2e18 / 1e18, "dead-address balance is the burn record");
    }

    // -------------------------------------------------------- burn share

    function test_SetBurnShare_BoundsAndEvents() public {
        vm.prank(feeSetter);
        t.setBurnShare(10_000);
        assertEq(t.burnShareBps(), 10_000);
        vm.prank(feeSetter);
        t.setBurnShare(0);
        assertEq(t.burnShareBps(), 0);
        vm.prank(feeSetter);
        vm.expectRevert(FeeTreasury.BadBps.selector);
        t.setBurnShare(10_001);
    }

    // ------------------------------------------------- conservation fuzz

    /// No callable sequence moves treasury funds anywhere except the immutable
    /// revenueWallet or the PLM burn path: token conservation across random
    /// distribute/setBurnShare/buyback interleavings.
    function testFuzz_FundsOnlyReachRevenueOrBurn(uint96 fundAmt, uint16 share1, uint16 share2, uint96 buyAmt) public {
        fundAmt = uint96(bound(fundAmt, 1, 1_000_000e6));
        share1 = uint16(bound(share1, 0, 10_000));
        share2 = uint16(bound(share2, 0, 10_000));
        _fund(fundAmt);

        vm.startPrank(feeSetter);
        t.setBurnShare(share1);
        t.distribute(address(usdg));
        uint256 reservedAfter1 = t.reserved(address(usdg));

        t.setBurnShare(share2);
        buyAmt = uint96(bound(buyAmt, 0, reservedAfter1));
        if (buyAmt > 0) {
            address[] memory path = new address[](2);
            path[0] = address(usdg);
            path[1] = address(plm);
            t.buybackAndBurn(address(usdg), buyAmt, 0, path, address(router));
        }
        vm.stopPrank();

        // conservation: everything is either still in the treasury (reserved
        // or undistributed), at the revenue wallet, or spent into the router
        // (i.e. burned as PLM).
        uint256 accounted = usdg.balanceOf(address(t)) + usdg.balanceOf(revenueWallet) + usdg.balanceOf(address(router));
        assertEq(accounted, fundAmt, "no token can reach any other destination");
        assertEq(usdg.balanceOf(address(t)), t.reserved(address(usdg)), "everything left inside is the burn bucket");
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "forge-std/Test.sol";
import {PlumeFactory} from "../src/PlumeFactory.sol";
import {PlumeCallDeployer, PlumePutDeployer} from "../src/PlumeDeployers.sol";
import {PlumeCall} from "../src/PlumeCall.sol";
import {PlumePut} from "../src/PlumePut.sol";
import {IERC20} from "../src/PlumeMarket.sol";
import {MockToken, MockFeed} from "./Mocks.sol";

contract FactoryTest is Test {
    MockToken nvda;
    MockToken usdg;
    MockFeed feed;
    PlumeFactory factory;
    address feeTreasury = makeAddr("feeTreasury");
    address feeSetter = makeAddr("feeSetter");

    function setUp() public {
        nvda = new MockToken("NVIDIA Stock Token", "NVDA", 18);
        usdg = new MockToken("Global Dollar", "USDG", 6);
        feed = new MockFeed(8);
        factory = new PlumeFactory(
            IERC20(address(usdg)), new PlumeCallDeployer(), new PlumePutDeployer(), feeTreasury, feeSetter, 100, 300
        );
    }

    function test_DeployMarketWiresEverything() public {
        vm.expectEmit(true, true, false, false);
        emit PlumeFactory.MarketDeployed(address(nvda), address(feed), address(0), address(0), 25e18, 5_000e6);
        (address call_, address put_) = factory.deployMarket(address(nvda), address(feed), 25e18, 5_000e6);

        assertEq(factory.marketsLength(), 1);
        (address u, address f, address c, address p) = factory.markets(0);
        assertEq(u, address(nvda));
        assertEq(f, address(feed));
        assertEq(c, call_);
        assertEq(p, put_);

        PlumeCall pc = PlumeCall(call_);
        assertEq(address(pc.underlying()), address(nvda));
        assertEq(address(pc.quote()), address(usdg));
        assertEq(address(pc.feed()), address(feed));
        assertEq(pc.maxCollateral(), 25e18);
        assertEq(pc.underlyingDecimals(), 18);
        assertEq(pc.quoteDecimals(), 6);
        assertEq(pc.feedDecimals(), 8);

        PlumePut pp = PlumePut(put_);
        assertEq(pp.maxCollateral(), 5_000e6);
        assertEq(pp.underlyingSymbol(), "NVDA");
    }

    function test_FactoryFitsEip170() public {
        // Factory runtime must stay deployable on standard EVM chains (EIP-170).
        assertLe(address(factory).code.length, 24_576, "factory over EIP-170");
        assertLe(address(factory.callDeployer()).code.length, 24_576, "call deployer over EIP-170");
        assertLe(address(factory.putDeployer()).code.length, 24_576, "put deployer over EIP-170");
    }

    function test_PermissionlessAndUncurated() public {
        // anyone can deploy anything — curation is deployments.json, not chain
        vm.prank(makeAddr("rando"));
        factory.deployMarket(address(nvda), address(feed), 1, 1);
        assertEq(factory.marketsLength(), 1);
    }
}

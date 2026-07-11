// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "forge-std/Script.sol";
import {PlumeFactory} from "../src/PlumeFactory.sol";
import {IERC20} from "../src/PlumeMarket.sol";
import {PlumeCallDeployer, PlumePutDeployer} from "../src/PlumeDeployers.sol";

/// Deploy the factory and (optionally) the first market.
///
/// Usage:
///   export DEPLOYER_PRIVATE_KEY=0x...
///   export QUOTE=0x...        # USDG
///   export UNDERLYING=0x...   # stock token (skip market deploy if unset)
///   export FEED=0x...         # Chainlink feed — docs.robinhood.com/chain -> Oracles & Price Feeds
///   export MAX_CALL_COLLATERAL=25000000000000000000   # 25 tokens (18dp NVDA)
///   export MAX_PUT_COLLATERAL=...                     # 5,000 USDG in QUOTE DECIMALS — check decimals()!
///   forge script script/Deploy.s.sol --rpc-url rh_testnet --broadcast
contract Deploy is Script {
    function run() external {
        vm.startBroadcast(vm.envUint("DEPLOYER_PRIVATE_KEY"));
        PlumeFactory factory = new PlumeFactory(
            IERC20(vm.envAddress("QUOTE")),
            new PlumeCallDeployer(),
            new PlumePutDeployer(),
            vm.envAddress("FEE_TREASURY"),
            vm.envAddress("FEE_SETTER"),
            uint16(vm.envOr("PREMIUM_FEE_BPS", uint256(100))),
            uint16(vm.envOr("SETTLEMENT_FEE_BPS", uint256(300)))
        );
        console2.log("PlumeFactory deployed:", address(factory));

        if (vm.envOr("UNDERLYING", address(0)) != address(0)) {
            (address call_, address put_) = factory.deployMarket(
                vm.envAddress("UNDERLYING"),
                vm.envAddress("FEED"),
                vm.envUint("MAX_CALL_COLLATERAL"),
                vm.envUint("MAX_PUT_COLLATERAL")
            );
            console2.log("PlumeCall:", call_);
            console2.log("PlumePut:", put_);
        }
        vm.stopBroadcast();
    }
}

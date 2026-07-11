// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PlumeCall} from "./PlumeCall.sol";
import {PlumePut} from "./PlumePut.sol";
import {IERC20, AggregatorV3Interface} from "./PlumeMarket.sol";

/// Each market's creation code lives in its own small deployer so the factory
/// runtime stays far below the EIP-170 24,576-byte limit (a factory embedding
/// both creation codes directly would exceed the limit).
/// Deployers are stateless and permissionless; provenance is enforced by the
/// factory recording only what IT deployed.
contract PlumeCallDeployer {
    function deploy(
        IERC20 underlying,
        IERC20 quote,
        AggregatorV3Interface feed,
        uint256 maxCollateral,
        address feeTreasury,
        address feeSetter,
        uint16 premiumFeeBps,
        uint16 settlementFeeBps
    ) external returns (address) {
        return address(
            new PlumeCall(underlying, quote, feed, maxCollateral, feeTreasury, feeSetter, premiumFeeBps, settlementFeeBps)
        );
    }
}

contract PlumePutDeployer {
    function deploy(
        IERC20 underlying,
        IERC20 quote,
        AggregatorV3Interface feed,
        uint256 maxCollateral,
        address feeTreasury,
        address feeSetter,
        uint16 premiumFeeBps,
        uint16 settlementFeeBps
    ) external returns (address) {
        return address(
            new PlumePut(underlying, quote, feed, maxCollateral, feeTreasury, feeSetter, premiumFeeBps, settlementFeeBps)
        );
    }
}

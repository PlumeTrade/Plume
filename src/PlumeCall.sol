// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PlumeMarket, IERC20, AggregatorV3Interface} from "./PlumeMarket.sol";
import {FullMath} from "./FullMath.sol";

/// Covered calls, cash-settled IN THE UNDERLYING stock token.
/// 1 call <=> 1 underlying token locked. Payoff per 1e18 options is
/// max(0, S - K) * unit / S underlying wei — strictly < one token at any
/// price, so the locked token fully covers the option forever (American-safe).
contract PlumeCall is PlumeMarket {
    constructor(
        IERC20 _underlying,
        IERC20 _quote,
        AggregatorV3Interface _feed,
        uint256 _maxCollateral,
        address _feeTreasury,
        address _feeSetter,
        uint16 _premiumFeeBps,
        uint16 _settlementFeeBps
    ) PlumeMarket(_underlying, _quote, _feed, _maxCollateral, _feeTreasury, _feeSetter, _premiumFeeBps, _settlementFeeBps) {}

    function _collateralToken() internal view override returns (IERC20) {
        return underlying;
    }

    function _collateralPerOption(uint128) internal view override returns (uint256) {
        return 10 ** underlyingDecimals; // exactly one token per option
    }

    function _payoutPerOption(uint128 strike, uint256 S) internal view override returns (uint256) {
        if (S <= strike) return 0;
        return FullMath.mulDiv(S - strike, 10 ** underlyingDecimals, S); // floor; < one token
    }

    function _optionLetter() internal pure override returns (bytes1) {
        return "C";
    }

    function _validateStrike(uint128) internal view override {
        // any nonzero uint128 strike is representable for calls
    }
}

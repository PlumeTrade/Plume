// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PlumeMarket, IERC20, AggregatorV3Interface} from "./PlumeMarket.sol";
import {FullMath} from "./FullMath.sol";

/// Cash-secured puts, collateralized and settled in the QUOTE token.
/// 1 put <=> strikeInQuote locked, where strikeInQuote is the strike scaled
/// generically from feed decimals to quote decimals (both read at deploy,
/// never assumed). Payoff per 1e18 options is
/// min(strikeInQuote, max(0, strikeInQuote - S_inQuote)) — always <= locked.
contract PlumePut is PlumeMarket {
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
        return quote;
    }

    /// Strike scaled feed decimals -> quote decimals, rounded UP so the locked
    /// collateral always covers the exact payoff.
    function _strikeInQuote(uint128 strike) internal view returns (uint256) {
        return FullMath.mulDivUp(strike, 10 ** quoteDecimals, 10 ** feedDecimals);
    }

    function _collateralPerOption(uint128 strike) internal view override returns (uint256) {
        return _strikeInQuote(strike);
    }

    function _payoutPerOption(uint128 strike, uint256 S) internal view override returns (uint256) {
        uint256 k = _strikeInQuote(strike);
        uint256 sQ = FullMath.mulDiv(S, 10 ** quoteDecimals, 10 ** feedDecimals); // floor
        if (sQ >= k) return 0;
        uint256 p = k - sQ;
        return p > k ? k : p; // min(k, k - sQ); explicit cap keeps the invariant obvious
    }

    function _optionLetter() internal pure override returns (bytes1) {
        return "P";
    }

    /// strikeInQuote must fit uint128 (stored as payoutPerOption at settlement).
    function _validateStrike(uint128 strike) internal view override {
        if (_strikeInQuote(strike) > type(uint128).max) revert BadStrike();
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PlumeCallDeployer, PlumePutDeployer} from "./PlumeDeployers.sol";
import {IERC20, AggregatorV3Interface} from "./PlumeMarket.sol";

/// Permissionless market factory: anyone can deploy a call+put pair for any
/// underlying/feed. There is NO owner and NO on-chain curation — the Plume
/// app lists only the markets recorded in deployments/{chainId}.json; anything
/// else that appears on the explorer is unvetted by definition.
///
/// Market creation code is delegated to two immutable deployer contracts so
/// this factory's runtime stays under the EIP-170 size limit.
contract PlumeFactory {
    struct Market {
        address underlying;
        address feed;
        address call;
        address put;
    }

    IERC20 public immutable quote;
    PlumeCallDeployer public immutable callDeployer;
    PlumePutDeployer public immutable putDeployer;
    // Fee pass-through: every market this factory deploys shares one
    // treasury, one feeSetter, and the same launch rates (adjustable later
    // per-market via setFees, always within the immutable hard caps).
    address public immutable feeTreasury;
    address public immutable feeSetter;
    uint16 public immutable premiumFeeBps;
    uint16 public immutable settlementFeeBps;
    Market[] public markets;

    event MarketDeployed(
        address indexed underlying,
        address indexed feed,
        address call,
        address put,
        uint256 maxCallCollateral,
        uint256 maxPutCollateral
    );

    constructor(
        IERC20 _quote,
        PlumeCallDeployer _callDeployer,
        PlumePutDeployer _putDeployer,
        address _feeTreasury,
        address _feeSetter,
        uint16 _premiumFeeBps,
        uint16 _settlementFeeBps
    ) {
        quote = _quote;
        callDeployer = _callDeployer;
        putDeployer = _putDeployer;
        feeTreasury = _feeTreasury;
        feeSetter = _feeSetter;
        premiumFeeBps = _premiumFeeBps;
        settlementFeeBps = _settlementFeeBps;
    }

    function deployMarket(address underlying, address feed, uint256 maxCallCollateral, uint256 maxPutCollateral)
        external
        returns (address call_, address put_)
    {
        call_ = callDeployer.deploy(
            IERC20(underlying), quote, AggregatorV3Interface(feed), maxCallCollateral, feeTreasury, feeSetter, premiumFeeBps, settlementFeeBps
        );
        put_ = putDeployer.deploy(
            IERC20(underlying), quote, AggregatorV3Interface(feed), maxPutCollateral, feeTreasury, feeSetter, premiumFeeBps, settlementFeeBps
        );

        markets.push(Market({underlying: underlying, feed: feed, call: call_, put: put_}));
        emit MarketDeployed(underlying, feed, call_, put_, maxCallCollateral, maxPutCollateral);
    }

    function marketsLength() external view returns (uint256) {
        return markets.length;
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "./PlumeMarket.sol";

interface IUniV2Router {
    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
}

interface IPLMBurnable {
    function burn(uint256 amount) external;
    function balanceOf(address) external view returns (uint256);
}

/// ---------------------------------------------------------------------------
/// FeeTreasury — receives every Plume fee (USDG for premium fees and put
/// settlement fees; the underlying stock token for call settlement fees).
///
/// Bounded-power design: EVERY function is operator-gated (feeSetter
/// only) — the earlier permissionless buyback design was rejected because a
/// zero-slippage public call is a sandwich-drain vector. The operator freely
/// sets the revenue/burn split and times operations, but can NEVER:
///   * send a single token to an arbitrary address — revenue goes only to the
///     immutable `revenueWallet`; the burn bucket can only ever buy PLM and
///     burn it;
///   * pull funds back out of the burn bucket (reservations are one-way);
///   * touch any user position or any market parameter beyond what setFees
///     on the markets allows (hard-capped there).
///
/// Burn semantics: if the PLM token exposes `burn(uint256)` that decrements
/// totalSupply, we call it (`burnViaDeadAddress = false`); otherwise we
/// transfer to 0x…dEaD and supply-tracking is via the dead-address balance —
/// the deployer verifies which applies BEFORE deploy.
/// ---------------------------------------------------------------------------
contract FeeTreasury {
    address public immutable revenueWallet; // immutable: even feeSetter cannot redirect revenue
    address public immutable plm; // already-deployed PLM token, fixed at deployment
    address public immutable feeSetter;
    bool public immutable burnViaDeadAddress;

    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    uint16 public burnShareBps; // launch 5000 = 50%; freely adjustable by feeSetter, <= 10000
    mapping(address => uint256) public reserved; // per-token burn bucket (one-way in)
    mapping(address => uint256) public minDistribution; // per-token dust threshold

    event Distributed(address indexed token, uint256 toBurnBucket, uint256 toRevenue);
    event BoughtBackAndBurned(address indexed feeToken, uint256 amountIn, uint256 plmBurned);
    event BurnShareSet(uint16 oldBps, uint16 newBps);
    event MinDistributionSet(address indexed token, uint256 amount);

    error NotFeeSetter();
    error BadBps();
    error BelowMinDistribution();
    error ExceedsReserved();
    error BadPath();
    error TransferFailed();

    modifier onlyFeeSetter() {
        if (msg.sender != feeSetter) revert NotFeeSetter();
        _;
    }

    constructor(address _revenueWallet, address _plm, address _feeSetter, uint16 _burnShareBps, bool _burnViaDeadAddress) {
        if (_burnShareBps > 10_000) revert BadBps();
        revenueWallet = _revenueWallet;
        plm = _plm;
        feeSetter = _feeSetter;
        burnShareBps = _burnShareBps;
        burnViaDeadAddress = _burnViaDeadAddress;
    }

    /// Split this contract's UNRESERVED balance of `token`: burnShareBps into
    /// the one-way burn bucket, remainder immediately to the immutable
    /// revenueWallet.
    function distribute(address token) external onlyFeeSetter {
        // Clamp (review F4): if the real balance dropped below the nominal
        // reservation (issuer wipe, corporate action, rebasing token), treat
        // the shortfall as zero available rather than bricking on underflow.
        uint256 bal = IERC20(token).balanceOf(address(this));
        uint256 res = reserved[token];
        uint256 available = bal > res ? bal - res : 0;
        if (available == 0 || available < minDistribution[token]) revert BelowMinDistribution();

        uint256 toBurn = available * burnShareBps / 10_000;
        uint256 toRevenue = available - toBurn;
        reserved[token] += toBurn; // one-way: nothing ever moves it back out
        emit Distributed(token, toBurn, toRevenue);
        if (toRevenue > 0 && !IERC20(token).transfer(revenueWallet, toRevenue)) revert TransferFailed();
    }

    /// Spend from the burn bucket ONLY: swap feeToken -> ... -> PLM via the
    /// operator-supplied router/path, then burn everything received. The
    /// operator is responsible for sane minPlmOut (slippage) — this call is
    /// operator-gated precisely so no third party can force a bad swap.
    function buybackAndBurn(address feeToken, uint256 amountIn, uint256 minPlmOut, address[] calldata path, address router)
        external
        onlyFeeSetter
    {
        if (amountIn > reserved[feeToken]) revert ExceedsReserved();
        if (path.length < 2 || path[0] != feeToken || path[path.length - 1] != plm) revert BadPath();
        reserved[feeToken] -= amountIn;

        if (!IERC20(feeToken).approve(router, amountIn)) revert TransferFailed();
        IUniV2Router(router).swapExactTokensForTokens(amountIn, minPlmOut, path, address(this), block.timestamp);

        uint256 got = IPLMBurnable(plm).balanceOf(address(this));
        if (burnViaDeadAddress) {
            if (!IERC20(plm).transfer(DEAD, got)) revert TransferFailed();
        } else {
            IPLMBurnable(plm).burn(got);
        }
        emit BoughtBackAndBurned(feeToken, amountIn, got);
    }

    function setBurnShare(uint16 newBps) external onlyFeeSetter {
        if (newBps > 10_000) revert BadBps();
        emit BurnShareSet(burnShareBps, newBps);
        burnShareBps = newBps; // applies to future distributions; reserved funds stay reserved
    }

    function setMinDistribution(address token, uint256 amount) external onlyFeeSetter {
        minDistribution[token] = amount;
        emit MinDistributionSet(token, amount);
    }
}

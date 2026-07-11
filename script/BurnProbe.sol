// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

interface IERC20View {
    function totalSupply() external view returns (uint256);
    function balanceOf(address) external view returns (uint256);
}

/// ---------------------------------------------------------------------------
/// BurnProbe — NEVER DEPLOYED. Off-chain tooling only.
///
/// deploy-market.ts injects this contract's RUNTIME bytecode at a scratch
/// address via eth_call state overrides (code override + a storage override
/// giving the scratch address a PLM balance), then eth_calls `probe(plm, amt)`
/// to observe — in pure simulation, zero transactions — what the operator-supplied
/// PLM token's `burn(uint256)` actually does:
///   * burnOk        — did the selector exist and the call succeed?
///   * tsBefore/After — did totalSupply decrement by the burned amount?
///   * balBefore/After — did the caller's balance decrement (sanity)?
/// The decision rule lives in script/lib/plm.ts (documented there).
/// ---------------------------------------------------------------------------
contract BurnProbe {
    function probe(address plm, uint256 amount)
        external
        returns (bool burnOk, uint256 tsBefore, uint256 tsAfter, uint256 balBefore, uint256 balAfter)
    {
        tsBefore = IERC20View(plm).totalSupply();
        balBefore = IERC20View(plm).balanceOf(address(this));
        (burnOk,) = plm.call(abi.encodeWithSignature("burn(uint256)", amount));
        tsAfter = IERC20View(plm).totalSupply();
        balAfter = IERC20View(plm).balanceOf(address(this));
    }
}

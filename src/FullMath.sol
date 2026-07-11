// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice 512-bit multiply-then-divide, floor and ceil variants.
/// Vendored (single function, no external dependency) from Remco Bloemen's
/// public-domain mulDiv (https://xn--2-umb.com/21/muldiv/), as used by
/// Uniswap v3 FullMath, adapted for solidity >=0.8 unchecked semantics.
library FullMath {
    /// @dev floor(a * b / d). Reverts if d == 0 or result overflows uint256.
    function mulDiv(uint256 a, uint256 b, uint256 d) internal pure returns (uint256 result) {
        unchecked {
            uint256 prod0;
            uint256 prod1;
            assembly {
                let mm := mulmod(a, b, not(0))
                prod0 := mul(a, b)
                prod1 := sub(sub(mm, prod0), lt(mm, prod0))
            }
            if (prod1 == 0) {
                require(d > 0);
                assembly {
                    result := div(prod0, d)
                }
                return result;
            }
            require(d > prod1);

            uint256 remainder;
            assembly {
                remainder := mulmod(a, b, d)
                prod1 := sub(prod1, gt(remainder, prod0))
                prod0 := sub(prod0, remainder)
            }

            uint256 twos = d & (0 - d);
            assembly {
                d := div(d, twos)
                prod0 := div(prod0, twos)
                twos := add(div(sub(0, twos), twos), 1)
            }
            prod0 |= prod1 * twos;

            uint256 inv = (3 * d) ^ 2;
            inv *= 2 - d * inv;
            inv *= 2 - d * inv;
            inv *= 2 - d * inv;
            inv *= 2 - d * inv;
            inv *= 2 - d * inv;
            inv *= 2 - d * inv;

            result = prod0 * inv;
        }
    }

    /// @dev ceil(a * b / d).
    function mulDivUp(uint256 a, uint256 b, uint256 d) internal pure returns (uint256 result) {
        result = mulDiv(a, b, d);
        if (mulmod(a, b, d) > 0) {
            result += 1;
        }
    }
}

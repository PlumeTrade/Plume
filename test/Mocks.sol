// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// Mintable ERC-20 with configurable decimals + Robinhood corporate-action
/// interface (uiMultiplier schedule) for guard testing.
contract MockToken {
    string public name;
    string public symbol;
    uint8 public immutable decimals;

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    // IScaledUIAmount
    uint256 public uiMultiplier = 1e18;
    uint256 public newUIMultiplier = 1e18;
    uint256 public effectiveAt;

    constructor(string memory _name, string memory _symbol, uint8 _decimals) {
        name = _name;
        symbol = _symbol;
        decimals = _decimals;
    }

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
    }

    function scheduleCorporateAction(uint256 _newMultiplier, uint256 _effectiveAt) external {
        newUIMultiplier = _newMultiplier;
        effectiveAt = _effectiveAt;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        if (allowance[from][msg.sender] != type(uint256).max) allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }
}

/// Chainlink-style mock with FULL ROUND HISTORY so round-bound settlement
/// (settle with round hint) is testable: pushRound appends rounds with
/// explicit timestamps; latestRoundData returns the last pushed round.
contract MockFeed {
    uint8 public immutable decimals;

    struct Round {
        int256 answer;
        uint256 updatedAt;
    }

    // roundId => data; ids sequential from 1 by default (explicit ids allowed
    // to simulate proxy phase boundaries).
    mapping(uint80 => Round) public rounds;
    uint80 public latestId;

    constructor(uint8 _decimals) {
        decimals = _decimals;
    }

    /// Append a round with explicit id (allows simulating phase jumps).
    function pushRoundAt(uint80 roundId, int256 answer, uint256 updatedAt) public {
        rounds[roundId] = Round(answer, updatedAt);
        if (roundId > latestId) latestId = roundId;
    }

    /// Append the next sequential round at the current block time.
    function pushRound(int256 answer) external {
        pushRoundAt(latestId + 1, answer, block.timestamp);
    }

    function pushRoundWithTime(int256 answer, uint256 updatedAt) external {
        pushRoundAt(latestId + 1, answer, updatedAt);
    }

    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        Round memory r = rounds[latestId];
        return (latestId, r.answer, r.updatedAt, r.updatedAt, latestId);
    }

    /// Nonexistent rounds return zeros (matches mainstream aggregator behavior).
    function getRoundData(uint80 _roundId)
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        Round memory r = rounds[_roundId];
        return (_roundId, r.answer, r.updatedAt, r.updatedAt, _roundId);
    }
}

/// Fixed-supply PLM stand-in: 10,000,000e18 minted once, burn() decrements
/// totalSupply (the semantics FeeTreasury verifies for on the real token).
contract MockPLM {
    string public constant name = "Plume Token";
    string public constant symbol = "PLM";
    uint8 public constant decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor() {
        totalSupply = 10_000_000e18;
        balanceOf[msg.sender] = totalSupply;
    }

    function transfer(address to, uint256 a) external returns (bool) {
        balanceOf[msg.sender] -= a;
        balanceOf[to] += a;
        return true;
    }

    function transferFrom(address f, address t, uint256 a) external returns (bool) {
        if (allowance[f][msg.sender] != type(uint256).max) allowance[f][msg.sender] -= a;
        balanceOf[f] -= a;
        balanceOf[t] += a;
        return true;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function burn(uint256 a) external {
        balanceOf[msg.sender] -= a;
        totalSupply -= a;
    }
}

/// Minimal UniswapV2-style router: pays out PLM at a fixed rate from its own
/// inventory. rate is PLM-wei out per 1e18 input-wei.
contract MockRouter {
    uint256 public rate;

    constructor(uint256 _rate) {
        rate = _rate;
    }

    function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256)
        external
        returns (uint256[] memory amounts)
    {
        MockToken(path[0]).transferFrom(msg.sender, address(this), amountIn);
        uint256 out = amountIn * rate / 1e18;
        require(out >= amountOutMin, "slippage");
        MockPLM(path[path.length - 1]).transfer(to, out);
        amounts = new uint256[](path.length);
        amounts[0] = amountIn;
        amounts[path.length - 1] = out;
    }
}

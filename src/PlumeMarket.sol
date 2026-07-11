// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {FullMath} from "./FullMath.sol";
import {PlumeSeriesToken} from "./PlumeSeriesToken.sol";

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
    function decimals() external view returns (uint8);
}

interface IERC20Symbol {
    function symbol() external view returns (string memory);
}

interface AggregatorV3Interface {
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
    function getRoundData(uint80 _roundId)
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
    function decimals() external view returns (uint8);
}

/// Robinhood stock tokens expose scheduled corporate-action multiplier changes.
interface IScaledUIAmount {
    function uiMultiplier() external view returns (uint256);
    function newUIMultiplier() external view returns (uint256);
    function effectiveAt() external view returns (uint256);
}

/// ---------------------------------------------------------------------------
/// PlumeMarket — shared engine for PlumeCall and PlumePut.
///
/// Fully collateralized, American-style, cash-settled options with ERC-20
/// series-token positions:
///   * Collateral invariant: an option cannot exist without full collateral
///     already locked. Payoffs cap below locked collateral at ANY price, so
///     American exercise is always solvent.
///   * Positions are PlumeSeriesToken ERC-20s (EIP-1167 clones, lazily
///     deployed on first buy). buy mints, exercise/redeem/buyToClose burn.
///   * American exercise at the CURRENT feed price (must be fresh within
///     EXERCISE_MAX_STALENESS). Assignment is pro-rata across all writers via
///     a per-series assignment index (no loops):
///       - scale (RAY): remaining unassigned fraction of this epoch. Each
///         exercise of `a` out of `O` outstanding multiplies scale by (O-a)/O.
///       - qIndex: cumulative Σ payout_i × Δscale_i. A writer's consumed
///         collateral since their snapshot is shares×(qIndex−qSnap)/(RAY·1e18).
///       - a writer's unassigned outstanding is shares×scale/RAY, with shares
///         re-snapshotted (checkpointed) on every writer interaction.
///       - when outstanding hits zero the epoch rolls (scale resets to RAY);
///         stale writers settle against epochFinalQ of their epoch.
///     Rounding always favors the contract: holder payouts floor, writer
///     deductions ceil, scale floors (assigned rounds up). Dust stays.
///   * Expiry settlement is ROUND-BOUND: settle(seriesId, roundId) verifies
///     via getRoundData that the hinted round is the EARLIEST round with
///     updatedAt >= expiry (previous round's updatedAt < expiry). Callable at
///     any time after expiry — deterministic regardless of caller/timing.
///     Grace only gates the worthless fallback, which additionally requires
///     the feed's LATEST round to still predate expiry (proof that no valid
///     round exists yet). answer <= 0 is rejected in every pricing path.
///     Proxy phase-boundary edge: if the hinted round is the first of its
///     aggregator phase (or the previous round is an invalid print), the
///     previous-round check is waived — documented, accepted edge.
/// ---------------------------------------------------------------------------
abstract contract PlumeMarket {
    using FullMath for uint256;

    // ------------------------------------------------------------------ types

    struct Series {
        uint128 strike; // in feed decimals
        uint40 expiry; // unix timestamp
        bool settled;
        uint128 payoutPerOption; // collateral wei per 1e18 options, set at settlement
        uint256 totalOutstanding; // sold - exercised - boughtToClose (1e18 = 1 option)
        address token; // PlumeSeriesToken clone; 0x0 until first buy
        uint64 epoch;
        uint192 scale; // RAY-scaled unassigned fraction of current epoch
        uint256 qIndex; // Σ payout_i × Δscale_i for current epoch
    }

    struct Offer {
        address writer;
        bytes32 seriesId;
        uint128 premiumPerOption; // quote wei per 1e18 options
        uint128 remaining; // unsold options still backed by this offer
    }

    struct WriterPos {
        uint256 shares; // unassigned outstanding = shares × scale / RAY
        uint256 qSnap; // qIndex at last checkpoint
        uint192 scaleSnap; // scale at last checkpoint
        uint64 epoch;
        uint256 credit; // collateral wei owed (assignment remainders), paid on reclaim
        uint256 assignedCum; // lifetime assigned options (1e18 scale) — UI/accounting only
    }

    // -------------------------------------------------------------- constants

    uint256 internal constant RAY = 1e27;
    uint256 internal constant OPT = 1e18; // 1e18 = one option on one token
    uint256 internal constant BPS = 10_000;
    /// Immutable fee ceilings: no path, for anyone, ever, may
    /// take a fee above these — enforced here, not by policy.
    uint16 public constant MAX_PREMIUM_FEE_BPS = 500; // 5%
    uint16 public constant MAX_SETTLEMENT_FEE_BPS = 1000; // 10%
    uint256 public constant MAX_TENOR = 30 days;
    uint256 public constant EXERCISE_MAX_STALENESS = 30 minutes;
    uint256 public constant SETTLE_GRACE = 24 hours;
    /// New writes into a series are blocked once scale has decayed below this
    /// (extreme repeated-exercise edge); other series are unaffected.
    uint192 internal constant SCALE_FLOOR = uint192(RAY / 1e15);

    // ---------------------------------------------------------------- storage

    IERC20 public immutable underlying; // stock token
    IERC20 public immutable quote; // premium currency (and put collateral), e.g. USDG
    AggregatorV3Interface public immutable feed;
    uint256 public immutable maxCollateral; // cap on totalLocked, in collateral wei

    uint8 public immutable feedDecimals;
    uint8 public immutable underlyingDecimals;
    uint8 public immutable quoteDecimals;

    address public immutable tokenImplementation;
    string public underlyingSymbol;

    /// Fee plumbing. Both fees are value-splits on numbers the
    /// protocol already computed: the premium fee splits the buyer's payment
    /// (never touches the vault); the settlement fee splits the HOLDER's
    /// payout at exercise/redeem. The assignment index, totalLocked, and every
    /// writer reclaim path track the FULL pre-fee amounts — writer math is
    /// byte-for-byte unchanged by fees.
    address public immutable feeTreasury;
    address public immutable feeSetter;
    uint16 public premiumFeeBps;
    uint16 public settlementFeeBps;
    /// Fail-isolated fee legs (review F1): if the treasury cannot receive
    /// (e.g. issuer-blocklisted), the fee escrows here and user flows proceed
    /// unaffected; anyone can sweep once the treasury is receivable again.
    /// Escrowed fees sit OUTSIDE totalLocked.
    uint256 public escrowedCollateralFees;
    uint256 public escrowedQuoteFees;

    uint256 public totalLocked; // collateral wei currently held for options/offers

    mapping(bytes32 => Series) internal _series;
    mapping(bytes32 => mapping(uint64 => uint256)) public epochFinalQ;
    mapping(bytes32 => mapping(address => WriterPos)) internal _writers;

    uint256 public nextOfferId = 1;
    mapping(uint256 => Offer) public offers;

    uint256 private _lock = 1;

    // ----------------------------------------------------------------- events

    event SeriesCreated(bytes32 indexed seriesId, uint128 strike, uint40 expiry);
    event Written(
        bytes32 indexed seriesId, uint256 indexed offerId, address indexed writer, uint256 amount, uint128 premiumPerOption
    );
    event OfferCancelled(uint256 indexed offerId, uint256 amount);
    event Bought(bytes32 indexed seriesId, uint256 indexed offerId, address indexed buyer, uint256 amount, uint256 premiumPaid);
    event SeriesTokenDeployed(bytes32 indexed seriesId, address token);
    event Exercised(bytes32 indexed seriesId, address indexed holder, uint256 amount, uint256 price, uint256 payout);
    event BoughtToClose(bytes32 indexed seriesId, address indexed writer, uint256 amount, uint256 collateralReleased);
    event Settled(bytes32 indexed seriesId, uint256 settlementPrice, uint128 payoutPerOption);
    event SettledWorthlessFallback(bytes32 indexed seriesId);
    event Redeemed(bytes32 indexed seriesId, address indexed holder, uint256 amount, uint256 paid);
    event Reclaimed(bytes32 indexed seriesId, address indexed writer, uint256 returned);
    event FeesSet(uint16 oldPremiumBps, uint16 oldSettlementBps, uint16 newPremiumBps, uint16 newSettlementBps);
    event FeePaid(bytes32 indexed seriesId, address indexed payer, uint8 kind, uint256 amount); // kind: 0 premium, 1 settlement
    event FeeEscrowed(uint8 kind, uint256 amount); // treasury unreachable; fee held for sweep
    event EscrowedFeesSwept(uint256 collateralAmount, uint256 quoteAmount);

    // ----------------------------------------------------------------- errors

    error Reentrancy();
    error BadExpiry();
    error BadAmount();
    error BadStrike();
    error CapReached();
    error CorporateActionScheduled(uint256 effectiveAt);
    error NotYourOffer();
    error OfferExhausted();
    error SeriesExpired();
    error SeriesUnknown();
    error NotExpired();
    error AlreadySettled();
    error NotSettled();
    error StalePrice();
    error BadRoundHint();
    error GraceNotOver();
    error FeedHasFreshRound();
    error ScaleExhausted();
    error ExceedsUnassigned();
    error NothingToReclaim();
    error TransferFailed();
    error FeeAboveCap();
    error NotFeeSetter();

    // ------------------------------------------------------------ constructor

    constructor(
        IERC20 _underlying,
        IERC20 _quote,
        AggregatorV3Interface _feed,
        uint256 _maxCollateral,
        address _feeTreasury,
        address _feeSetter,
        uint16 _premiumFeeBps,
        uint16 _settlementFeeBps
    ) {
        underlying = _underlying;
        quote = _quote;
        feed = _feed;
        maxCollateral = _maxCollateral;

        if (_premiumFeeBps > MAX_PREMIUM_FEE_BPS || _settlementFeeBps > MAX_SETTLEMENT_FEE_BPS) revert FeeAboveCap();
        feeTreasury = _feeTreasury;
        feeSetter = _feeSetter;
        premiumFeeBps = _premiumFeeBps;
        settlementFeeBps = _settlementFeeBps;

        // Read every decimals() — never assume (Paxos stables are inconsistent
        // across tokens and chains; feeds are typically 8 but not guaranteed).
        feedDecimals = _feed.decimals();
        underlyingDecimals = _underlying.decimals();
        quoteDecimals = _quote.decimals();

        PlumeSeriesToken impl = new PlumeSeriesToken();
        impl.initialize("Plume Series Token (implementation)", "PLUME-IMPL"); // brick the implementation
        tokenImplementation = address(impl);

        try IERC20Symbol(address(_underlying)).symbol() returns (string memory s) {
            underlyingSymbol = s;
        } catch {
            underlyingSymbol = "ASSET";
        }
    }

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    /// Operator-adjustable within the immutable ceilings; zero is valid; a
    /// change applies to the very next buy/exercise/redeem. A compromised
    /// feeSetter can move rates within the caps but can never exceed them,
    /// redirect funds, or touch any position.
    function setFees(uint16 newPremiumBps, uint16 newSettlementBps) external {
        if (msg.sender != feeSetter) revert NotFeeSetter();
        if (newPremiumBps > MAX_PREMIUM_FEE_BPS || newSettlementBps > MAX_SETTLEMENT_FEE_BPS) revert FeeAboveCap();
        emit FeesSet(premiumFeeBps, settlementFeeBps, newPremiumBps, newSettlementBps);
        premiumFeeBps = newPremiumBps;
        settlementFeeBps = newSettlementBps;
    }

    /// Settlement-fee split on a holder payout: the vault releases the FULL
    /// formula amount (totalLocked already decremented by the caller);
    /// the fee slice is redirected to the treasury. Fee floors — the holder
    /// keeps the rounding wei. The treasury leg is FAIL-ISOLATED: if the
    /// treasury cannot receive, the fee escrows and the holder is still paid.
    function _pushPayoutMinusFee(bytes32 sid, address holder, uint256 payout) internal {
        if (payout == 0) return;
        uint256 fee = payout * settlementFeeBps / BPS;
        if (fee > 0) {
            emit FeePaid(sid, holder, 1, fee);
            if (!_tryPush(_collateralToken(), feeTreasury, fee)) {
                escrowedCollateralFees += fee;
                emit FeeEscrowed(1, fee);
            }
        }
        _push(_collateralToken(), holder, payout - fee);
    }

    /// Anyone may forward escrowed fees once the treasury is receivable again.
    function sweepEscrowedFees() external nonReentrant {
        uint256 c = escrowedCollateralFees;
        uint256 q = escrowedQuoteFees;
        if (c == 0 && q == 0) revert BadAmount();
        escrowedCollateralFees = 0;
        escrowedQuoteFees = 0;
        emit EscrowedFeesSwept(c, q);
        if (c > 0) _push(_collateralToken(), feeTreasury, c);
        if (q > 0) _push(quote, feeTreasury, q);
    }

    function _tryPush(IERC20 t, address to, uint256 amount) internal returns (bool) {
        try t.transfer(to, amount) returns (bool ok) {
            return ok;
        } catch {
            return false;
        }
    }

    function _tryPullTo(IERC20 t, address from, address to, uint256 amount) internal returns (bool) {
        try t.transferFrom(from, to, amount) returns (bool ok) {
            return ok;
        } catch {
            return false;
        }
    }

    // ------------------------------------------------------- virtual (C vs P)

    /// Collateral token this market locks (underlying for calls, quote for puts).
    function _collateralToken() internal view virtual returns (IERC20);

    /// Collateral wei locked per 1e18 options at the given strike.
    function _collateralPerOption(uint128 strike) internal view virtual returns (uint256);

    /// Payout in collateral wei per 1e18 options at price S (feed decimals).
    /// MUST be <= _collateralPerOption(strike) for every S > 0.
    function _payoutPerOption(uint128 strike, uint256 S) internal view virtual returns (uint256);

    /// "C" or "P" for series token naming.
    function _optionLetter() internal pure virtual returns (bytes1);

    /// Revert BadStrike for strikes whose derived values can't be represented
    /// (e.g. put strikeInQuote must fit uint128 for payoutPerOption).
    function _validateStrike(uint128 strike) internal view virtual;

    // ------------------------------------------------------------------ write

    function seriesIdFor(uint128 strike, uint40 expiry) public pure returns (bytes32) {
        return keccak256(abi.encode(strike, expiry));
    }

    /// Lock collateral for `amount` options and list them at `premiumPerOption`.
    function writeAndList(uint128 strike, uint40 expiry, uint256 amount, uint128 premiumPerOption)
        external
        nonReentrant
        returns (uint256 offerId)
    {
        if (amount == 0 || amount > type(uint128).max) revert BadAmount();
        if (strike == 0) revert BadStrike();
        _validateStrike(strike);
        if (expiry <= block.timestamp || expiry > block.timestamp + MAX_TENOR) revert BadExpiry();
        _checkNoScheduledCorporateAction(expiry);

        bytes32 sid = seriesIdFor(strike, expiry);
        Series storage s = _series[sid];
        if (s.expiry == 0) {
            s.strike = strike;
            s.expiry = expiry;
            s.scale = uint192(RAY);
            emit SeriesCreated(sid, strike, expiry);
        } else if (s.scale < SCALE_FLOOR) {
            revert ScaleExhausted();
        }

        uint256 lockAmt = FullMath.mulDivUp(amount, _collateralPerOption(strike), OPT);
        totalLocked += lockAmt;
        if (totalLocked > maxCollateral) revert CapReached();
        _pull(_collateralToken(), msg.sender, lockAmt);

        offerId = nextOfferId++;
        offers[offerId] =
            Offer({writer: msg.sender, seriesId: sid, premiumPerOption: premiumPerOption, remaining: uint128(amount)});
        emit Written(sid, offerId, msg.sender, amount, premiumPerOption);
    }

    /// Un-list unsold options and get the backing collateral back.
    function cancelOffer(uint256 offerId, uint256 amount) external nonReentrant {
        Offer storage o = offers[offerId];
        if (o.writer != msg.sender) revert NotYourOffer();
        if (amount == 0 || amount > o.remaining) revert BadAmount();
        o.remaining -= uint128(amount);

        uint256 release = FullMath.mulDiv(amount, _collateralPerOption(_series[o.seriesId].strike), OPT);
        totalLocked -= release;
        emit OfferCancelled(offerId, amount);
        _push(_collateralToken(), msg.sender, release);
    }

    /// Writer closes part of their own SOLD, UNASSIGNED outstanding by burning
    /// series tokens (their own or bought on secondary). Releases collateral.
    function buyToClose(bytes32 sid, uint256 amount) external nonReentrant {
        Series storage s = _series[sid];
        if (s.expiry == 0) revert SeriesUnknown();
        if (block.timestamp >= s.expiry) revert SeriesExpired();
        if (amount == 0) revert BadAmount();

        WriterPos storage w = _writers[sid][msg.sender];
        _checkpoint(s, sid, w);

        uint256 unassigned = FullMath.mulDiv(w.shares, s.scale, RAY);
        if (amount > unassigned) revert ExceedsUnassigned();

        PlumeSeriesToken(s.token).burn(msg.sender, amount); // reverts if balance too low

        // Round the share reduction UP so the writer can never keep phantom outstanding.
        uint256 sharesDelta = FullMath.mulDivUp(amount, RAY, s.scale);
        w.shares = sharesDelta >= w.shares ? 0 : w.shares - sharesDelta;
        s.totalOutstanding -= amount;

        uint256 release = FullMath.mulDiv(amount, _collateralPerOption(s.strike), OPT);
        totalLocked -= release;
        emit BoughtToClose(sid, msg.sender, amount, release);
        _push(_collateralToken(), msg.sender, release);
    }

    // -------------------------------------------------------------------- buy

    function buy(uint256 offerId, uint256 amount) external nonReentrant {
        Offer storage o = offers[offerId];
        if (amount == 0 || amount > o.remaining) revert OfferExhausted();
        bytes32 sid = o.seriesId;
        Series storage s = _series[sid];
        if (block.timestamp >= s.expiry) revert SeriesExpired();
        if (s.scale < SCALE_FLOOR) revert ScaleExhausted(); // keeps shares bounded

        o.remaining -= uint128(amount);

        // Writer takes on sold obligation: checkpoint, then add shares at current scale.
        WriterPos storage w = _writers[sid][o.writer];
        _checkpoint(s, sid, w);
        w.shares += FullMath.mulDiv(amount, RAY, s.scale);
        s.totalOutstanding += amount;

        if (s.token == address(0)) {
            s.token = _deploySeriesToken(sid, s.strike, s.expiry);
        }
        PlumeSeriesToken(s.token).mint(msg.sender, amount);

        // Premium fee is a pure payment split: buyer pays the same listed
        // total; the writer receives (BPS - premiumFeeBps)/BPS of it. The
        // vault never holds premiums, so collateral math is untouched.
        uint256 premium = FullMath.mulDiv(amount, o.premiumPerOption, OPT);
        emit Bought(sid, offerId, msg.sender, amount, premium);
        if (premium > 0) {
            uint256 fee = premium * premiumFeeBps / BPS;
            if (fee > 0) {
                emit FeePaid(sid, msg.sender, 0, fee);
                // Fail-isolated: a blocklisted treasury must not block buys —
                // the fee is still collected from the buyer, held in escrow.
                if (!_tryPullTo(quote, msg.sender, feeTreasury, fee)) {
                    _pull(quote, msg.sender, fee);
                    escrowedQuoteFees += fee;
                    emit FeeEscrowed(0, fee);
                }
            }
            _pullTo(quote, msg.sender, o.writer, premium - fee);
        }
    }

    // --------------------------------------------------------------- exercise

    /// American exercise: burn `amount` options for intrinsic value at the
    /// CURRENT feed price (fresh within EXERCISE_MAX_STALENESS). Assignment is
    /// spread pro-rata over all writers via the assignment index.
    function exercise(bytes32 sid, uint256 amount) external nonReentrant {
        Series storage s = _series[sid];
        if (s.expiry == 0 || s.token == address(0)) revert SeriesUnknown();
        if (block.timestamp >= s.expiry) revert SeriesExpired();
        if (amount == 0) revert BadAmount();

        (, int256 answer,, uint256 updatedAt,) = feed.latestRoundData();
        if (answer <= 0 || updatedAt == 0 || block.timestamp - updatedAt > EXERCISE_MAX_STALENESS) {
            revert StalePrice();
        }
        uint256 S = uint256(answer);
        uint256 p = _payoutPerOption(s.strike, S);

        PlumeSeriesToken(s.token).burn(msg.sender, amount); // reverts if balance too low

        uint256 O = s.totalOutstanding; // token supply mirrors this; burn above guarantees amount <= O
        uint192 scaleBefore = s.scale;
        // floor => scale decays a hair fast => assigned rounds up => contract-favoring
        uint192 scaleAfter = uint192(FullMath.mulDiv(scaleBefore, O - amount, O));
        // Defense in depth (review F3): scale may only reach 0 on a full
        // exercise (epoch roll below); otherwise open writers would be frozen
        // at zero unassigned with options still outstanding (needs O > RAY).
        if (scaleAfter == 0 && amount != O) revert BadAmount();
        s.qIndex += p * (scaleBefore - scaleAfter);
        s.scale = scaleAfter;
        s.totalOutstanding = O - amount;

        if (s.totalOutstanding == 0) {
            // Epoch roll: everything assigned; stale writers settle vs epochFinalQ.
            epochFinalQ[sid][s.epoch] = s.qIndex;
            s.epoch += 1;
            s.scale = uint192(RAY);
            s.qIndex = 0;
        }

        uint256 payout = FullMath.mulDiv(amount, p, OPT); // floor; FULL formula amount
        totalLocked -= payout; // index + writer accounting track pre-fee value
        emit Exercised(sid, msg.sender, amount, S, payout);
        _pushPayoutMinusFee(sid, msg.sender, payout);
    }

    // ------------------------------------------------------------- settlement

    /// Round-bound settlement: `roundId` must be the EARLIEST feed round with
    /// updatedAt >= expiry. Callable by anyone, at any time after expiry —
    /// the result is identical regardless of caller or timing.
    function settle(bytes32 sid, uint80 roundId) external {
        Series storage s = _series[sid];
        if (s.expiry == 0) revert SeriesUnknown();
        if (block.timestamp < s.expiry) revert NotExpired();
        if (s.settled) revert AlreadySettled();

        (, int256 answer,, uint256 updatedAt,) = feed.getRoundData(roundId);
        if (answer <= 0 || updatedAt == 0 || updatedAt < s.expiry) revert BadRoundHint();

        // Previous round must predate expiry — otherwise the hint is not the
        // earliest. Waived at aggregator phase boundaries (first round of a
        // phase) and when the previous round is an invalid print (answer<=0),
        // both documented accepted edges; nonexistent rounds report updatedAt 0
        // which passes the predates-expiry check by construction.
        uint64 aggRoundId = uint64(roundId); // proxy id = phase<<64 | aggregator round
        if (aggRoundId > 1) {
            try feed.getRoundData(roundId - 1) returns (uint80, int256 prevAnswer, uint256, uint256 prevUpdatedAt, uint80) {
                if (prevUpdatedAt >= s.expiry && prevAnswer > 0) revert BadRoundHint();
            } catch {
                // history unavailable — accept (real Chainlink aggregators do not revert here)
            }
        }

        uint256 p = _payoutPerOption(s.strike, uint256(answer));
        s.settled = true;
        // safe: p <= _collateralPerOption(strike) <= uint128.max (enforced by _validateStrike at write)
        // forge-lint: disable-next-line(unsafe-typecast)
        s.payoutPerOption = uint128(p);
        emit Settled(sid, uint256(answer), s.payoutPerOption);
    }

    /// Escape hatch, minimized: only after expiry + grace AND only while the
    /// feed's latest round still predates expiry (i.e. provably no valid
    /// settlement round exists). Writers made whole, holders zero.
    function settleWorthlessFallback(bytes32 sid) external {
        Series storage s = _series[sid];
        if (s.expiry == 0) revert SeriesUnknown();
        if (s.settled) revert AlreadySettled();
        if (block.timestamp <= uint256(s.expiry) + SETTLE_GRACE) revert GraceNotOver();

        (,,, uint256 updatedAt,) = feed.latestRoundData();
        // ANY post-expiry round — valid print or not — proves the feed is alive
        // past expiry, so settle() (with the earliest VALID round) is the only
        // correct path. Gating on answer>0 here would let a single bad print
        // unlock the fallback and zero out ITM holders (adversarial review F1).
        if (updatedAt >= s.expiry) revert FeedHasFreshRound();

        s.settled = true;
        s.payoutPerOption = 0;
        emit SettledWorthlessFallback(sid);
    }

    /// Holder burns options for their expiry payout.
    function redeem(bytes32 sid, uint256 amount) external nonReentrant {
        Series storage s = _series[sid];
        if (!s.settled) revert NotSettled();
        if (amount == 0) revert BadAmount();

        PlumeSeriesToken(s.token).burn(msg.sender, amount);
        s.totalOutstanding -= amount;

        uint256 owed = FullMath.mulDiv(amount, s.payoutPerOption, OPT); // floor; FULL formula amount
        totalLocked -= owed; // writer reclaim math sees only the pre-fee value
        emit Redeemed(sid, msg.sender, amount, owed);
        _pushPayoutMinusFee(sid, msg.sender, owed);
    }

    /// Writer withdraws everything currently owed to them in this series:
    /// assignment-released collateral at any time, plus — after settlement —
    /// the remainder on their still-open outstanding.
    function reclaim(bytes32 sid) external nonReentrant {
        Series storage s = _series[sid];
        if (s.expiry == 0) revert SeriesUnknown();

        WriterPos storage w = _writers[sid][msg.sender];
        _checkpoint(s, sid, w);

        if (s.settled && w.shares > 0) {
            uint256 open = FullMath.mulDiv(w.shares, s.scale, RAY);
            uint256 gross = FullMath.mulDiv(open, _collateralPerOption(s.strike), OPT); // floor
            uint256 deduction = FullMath.mulDivUp(open, s.payoutPerOption, OPT); // ceil
            w.credit += gross > deduction ? gross - deduction : 0;
            w.shares = 0;
        }

        uint256 amount = w.credit;
        if (amount == 0) revert NothingToReclaim();
        w.credit = 0;
        totalLocked -= amount;
        emit Reclaimed(sid, msg.sender, amount);
        _push(_collateralToken(), msg.sender, amount);
    }

    // ------------------------------------------------------------------ views

    function series(bytes32 sid)
        external
        view
        returns (uint128 strike, uint40 expiry, bool settled, uint128 payoutPerOption, uint256 totalOutstanding)
    {
        Series storage s = _series[sid];
        return (s.strike, s.expiry, s.settled, s.payoutPerOption, s.totalOutstanding);
    }

    function seriesToken(bytes32 sid) external view returns (address) {
        return _series[sid].token;
    }

    function seriesState(bytes32 sid) external view returns (uint64 epoch, uint192 scale, uint256 qIndex) {
        Series storage s = _series[sid];
        return (s.epoch, s.scale, s.qIndex);
    }

    /// (unassignedOutstanding, assignedSoFar lifetime, releasedCollateral
    /// withdrawable via reclaim right now — excludes post-settlement remainder).
    function writerState(bytes32 sid, address writer)
        external
        view
        returns (uint256 unassignedOutstanding, uint256 assignedSoFar, uint256 releasedCollateral)
    {
        Series storage s = _series[sid];
        WriterPos storage w = _writers[sid][writer];
        (uint256 shares, uint256 creditDelta, uint256 assignedDelta) = _checkpointView(s, sid, w);
        unassignedOutstanding = FullMath.mulDiv(shares, s.scale, RAY);
        assignedSoFar = w.assignedCum + assignedDelta;
        releasedCollateral = w.credit + creditDelta;
    }

    // ---------------------------------------------------------------- helpers

    /// Realize a writer's assignment (consumed payouts + released remainder)
    /// since their last snapshot, then re-snapshot at current epoch/scale/q.
    function _checkpoint(Series storage s, bytes32 sid, WriterPos storage w) internal {
        (uint256 newShares, uint256 creditDelta, uint256 assignedDelta) = _checkpointView(s, sid, w);
        w.shares = newShares;
        w.credit += creditDelta;
        w.assignedCum += assignedDelta;
        w.qSnap = s.qIndex;
        w.scaleSnap = s.scale;
        w.epoch = s.epoch;
    }

    function _checkpointView(Series storage s, bytes32 sid, WriterPos storage w)
        internal
        view
        returns (uint256 newShares, uint256 creditDelta, uint256 assignedDelta)
    {
        if (w.shares == 0) return (0, 0, 0);

        uint256 c = _collateralPerOption(s.strike);
        if (w.epoch < s.epoch) {
            // Old epoch ended with everything assigned (scale -> 0).
            uint256 qEnd = epochFinalQ[sid][w.epoch];
            assignedDelta = FullMath.mulDiv(w.shares, w.scaleSnap, RAY);
            uint256 consumed = FullMath.mulDivUp(w.shares, qEnd - w.qSnap, RAY * OPT);
            uint256 released = FullMath.mulDiv(assignedDelta, c, OPT);
            creditDelta = released > consumed ? released - consumed : 0;
            newShares = 0;
        } else {
            assignedDelta = FullMath.mulDiv(w.shares, w.scaleSnap - s.scale, RAY);
            uint256 consumed = FullMath.mulDivUp(w.shares, s.qIndex - w.qSnap, RAY * OPT);
            uint256 released = FullMath.mulDiv(assignedDelta, c, OPT);
            creditDelta = released > consumed ? released - consumed : 0;
            newShares = w.shares;
        }
    }

    function _deploySeriesToken(bytes32 sid, uint128 strike, uint40 expiry) internal returns (address token) {
        address impl = tokenImplementation;
        // OpenZeppelin Clones.clone (EIP-1167 minimal proxy), packed variant.
        assembly {
            mstore(0x00, or(shr(0xe8, shl(0x60, impl)), 0x3d602d80600a3d3981f3363d3d373d3d3d363d73000000))
            mstore(0x20, or(shl(0x78, impl), 0x5af43d82803e903d91602b57fd5bf3))
            token := create(0, 0x09, 0x37)
        }
        if (token == address(0)) revert TransferFailed();

        (string memory name_, string memory symbol_) = _seriesTokenMeta(strike, expiry);
        PlumeSeriesToken(token).initialize(name_, symbol_);
        emit SeriesTokenDeployed(sid, token);
    }

    /// "NVDA 160C 2026-07-17" / "NVDA-C160-0717". Strike rendered as whole
    /// units (feed decimals truncated) — display-only, the id is exact.
    function _seriesTokenMeta(uint128 strike, uint40 expiry)
        internal
        view
        returns (string memory name_, string memory symbol_)
    {
        uint256 whole = uint256(strike) / (10 ** feedDecimals);
        (uint256 y, uint256 m, uint256 d) = _civilFromUnix(expiry);
        string memory K = _u2s(whole);
        bytes1 cp = _optionLetter();
        name_ = string(
            abi.encodePacked(underlyingSymbol, " ", K, cp, " ", _u2s(y), "-", _pad2(m), "-", _pad2(d))
        );
        symbol_ = string(abi.encodePacked(underlyingSymbol, "-", cp, K, "-", _pad2(m), _pad2(d)));
    }

    /// Howard Hinnant's civil_from_days, days since 1970-01-01.
    function _civilFromUnix(uint256 ts) internal pure returns (uint256 y, uint256 m, uint256 d) {
        uint256 z = ts / 86400 + 719468;
        uint256 era = z / 146097;
        uint256 doe = z - era * 146097;
        uint256 yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
        uint256 doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        uint256 mp = (5 * doy + 2) / 153;
        d = doy - (153 * mp + 2) / 5 + 1;
        m = mp < 10 ? mp + 3 : mp - 9;
        y = yoe + era * 400 + (m <= 2 ? 1 : 0);
    }

    function _u2s(uint256 v) internal pure returns (string memory) {
        if (v == 0) return "0";
        bytes memory buf = new bytes(78);
        uint256 i = 78;
        while (v != 0) {
            i--;
            buf[i] = bytes1(uint8(48 + (v % 10)));
            v /= 10;
        }
        bytes memory out = new bytes(78 - i);
        for (uint256 j = 0; j < out.length; j++) {
            out[j] = buf[i + j];
        }
        return string(out);
    }

    function _pad2(uint256 v) internal pure returns (string memory) {
        return v < 10 ? string(abi.encodePacked("0", _u2s(v))) : _u2s(v);
    }

    /// Block writing when the underlying has a corporate-action multiplier
    /// change scheduled to hit before this expiry. Tokens that don't expose
    /// the interface pass through (mocks / other ERC-20s).
    function _checkNoScheduledCorporateAction(uint40 expiry) internal view {
        try IScaledUIAmount(address(underlying)).effectiveAt() returns (uint256 effAt) {
            if (effAt > block.timestamp && effAt <= expiry) {
                uint256 cur = IScaledUIAmount(address(underlying)).uiMultiplier();
                uint256 pending = IScaledUIAmount(address(underlying)).newUIMultiplier();
                if (pending != cur) revert CorporateActionScheduled(effAt);
            }
        } catch {}
    }

    function _pull(IERC20 t, address from, uint256 amount) internal {
        if (!t.transferFrom(from, address(this), amount)) revert TransferFailed();
    }

    function _pullTo(IERC20 t, address from, address to, uint256 amount) internal {
        if (!t.transferFrom(from, to, amount)) revert TransferFailed();
    }

    function _push(IERC20 t, address to, uint256 amount) internal {
        if (!t.transfer(to, amount)) revert TransferFailed();
    }
}

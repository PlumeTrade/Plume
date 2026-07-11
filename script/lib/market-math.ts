/**
 * Exact bigint mirror of PlumeMarket accounting, used by the e2e cycle to
 * assert EVERY balance delta to the wei (never approximate). Mirrors:
 *   - rounding discipline: payouts floor, collateral deductions/locks ceil;
 *   - the pro-rata assignment index (scale RAY / qIndex / epoch roll);
 *   - per-writer checkpointing (shares, qSnap, scaleSnap, credit).
 * Any divergence between this model and on-chain state is a FAILURE of the
 * cycle (either the model or the contract is wrong — both are stop-ship).
 *
 * FEES: both fees are VALUE SPLITS bolted onto numbers the
 * protocol already computed — so this model keeps tracking the FULL pre-fee
 * amounts everywhere (premiums, payouts, the assignment index, writer
 * credit), exactly like the contract's internal accounting, and exposes
 * premiumFee()/settlementFee() so the cycle can assert the split legs
 * (writer receives premium−fee; holder receives payout−fee; treasury
 * receives fee). Writer collateral math has NO fee terms by construction —
 * asserting reclaim against this model IS the fee-neutrality check.
 */

export const RAY = 10n ** 27n;
export const OPT = 10n ** 18n;

export function mulDiv(a: bigint, b: bigint, d: bigint): bigint {
  return (a * b) / d; // bigint division floors for non-negative operands
}

export function mulDivUp(a: bigint, b: bigint, d: bigint): bigint {
  const p = a * b;
  return p / d + (p % d === 0n ? 0n : 1n);
}

export type MarketKind = "call" | "put";

export interface WriterModel {
  shares: bigint;
  qSnap: bigint;
  scaleSnap: bigint;
  epoch: bigint;
  credit: bigint;
  assignedCum: bigint;
}

/** One option series in one market — everything needed for exact assertions. */
export class SeriesModel {
  readonly kind: MarketKind;
  readonly strike: bigint; // feed decimals
  readonly feedDecimals: bigint;
  readonly underlyingDecimals: bigint;
  readonly quoteDecimals: bigint;

  /** Current fee rates (mirrors the market's stored bps; update via setFees
   *  whenever the on-chain rates change — buy/exercise/redeem read CURRENT). */
  premiumFeeBps = 0n;
  settlementFeeBps = 0n;

  scale: bigint = RAY;
  qIndex = 0n;
  epoch = 0n;
  totalOutstanding = 0n;
  settled = false;
  payoutPerOptionAtSettle = 0n;
  epochFinalQ = new Map<bigint, bigint>();
  writers = new Map<string, WriterModel>();

  constructor(args: {
    kind: MarketKind;
    strike: bigint;
    feedDecimals: number;
    underlyingDecimals: number;
    quoteDecimals: number;
  }) {
    this.kind = args.kind;
    this.strike = args.strike;
    this.feedDecimals = BigInt(args.feedDecimals);
    this.underlyingDecimals = BigInt(args.underlyingDecimals);
    this.quoteDecimals = BigInt(args.quoteDecimals);
  }

  // -------------------------------------------------- fee math (per contract)

  setFees(premiumBps: bigint, settlementBps: bigint): void {
    if (premiumBps > 500n || settlementBps > 1000n) throw new Error("model: FeeAboveCap (immutable on-chain ceilings 500/1000)");
    this.premiumFeeBps = premiumBps;
    this.settlementFeeBps = settlementBps;
  }

  /** Premium fee skimmed at buy(): floor(premium × bps / 10000). Buyer pays the
   *  full listed total; writer receives premium − fee; treasury receives fee. */
  premiumFee(premium: bigint): bigint {
    return (premium * this.premiumFeeBps) / 10_000n;
  }

  /** Settlement fee skimmed from the HOLDER's payout at exercise()/redeem():
   *  floor(payout × bps / 10000). Holder receives payout − fee; treasury the
   *  fee; the writer-side release of `payout` is unchanged. */
  settlementFee(payout: bigint): bigint {
    return (payout * this.settlementFeeBps) / 10_000n;
  }

  // ------------------------------------------------ payoff math (per contract)

  /** Put strike scaled feed->quote decimals, rounded UP (PlumePut._strikeInQuote). */
  strikeInQuote(): bigint {
    return mulDivUp(this.strike, 10n ** this.quoteDecimals, 10n ** this.feedDecimals);
  }

  /** Collateral wei locked per 1e18 options. */
  collateralPerOption(): bigint {
    return this.kind === "call" ? 10n ** this.underlyingDecimals : this.strikeInQuote();
  }

  /** Payout in collateral wei per 1e18 options at feed price S. */
  payoutPerOption(S: bigint): bigint {
    if (this.kind === "call") {
      if (S <= this.strike) return 0n;
      return mulDiv(S - this.strike, 10n ** this.underlyingDecimals, S);
    }
    const k = this.strikeInQuote();
    const sQ = mulDiv(S, 10n ** this.quoteDecimals, 10n ** this.feedDecimals);
    if (sQ >= k) return 0n;
    const p = k - sQ;
    return p > k ? k : p;
  }

  // ------------------------------------------------------------ writer helpers

  private writer(addr: string): WriterModel {
    const key = addr.toLowerCase();
    let w = this.writers.get(key);
    if (!w) {
      w = { shares: 0n, qSnap: 0n, scaleSnap: RAY, epoch: 0n, credit: 0n, assignedCum: 0n };
      this.writers.set(key, w);
    }
    return w;
  }

  /** Mirror of PlumeMarket._checkpointView. */
  private checkpointView(w: WriterModel): { newShares: bigint; creditDelta: bigint; assignedDelta: bigint } {
    if (w.shares === 0n) return { newShares: 0n, creditDelta: 0n, assignedDelta: 0n };
    const c = this.collateralPerOption();
    if (w.epoch < this.epoch) {
      const qEnd = this.epochFinalQ.get(w.epoch) ?? 0n;
      const assignedDelta = mulDiv(w.shares, w.scaleSnap, RAY);
      const consumed = mulDivUp(w.shares, qEnd - w.qSnap, RAY * OPT);
      const released = mulDiv(assignedDelta, c, OPT);
      return { newShares: 0n, creditDelta: released > consumed ? released - consumed : 0n, assignedDelta };
    }
    const assignedDelta = mulDiv(w.shares, w.scaleSnap - this.scale, RAY);
    const consumed = mulDivUp(w.shares, this.qIndex - w.qSnap, RAY * OPT);
    const released = mulDiv(assignedDelta, c, OPT);
    return { newShares: w.shares, creditDelta: released > consumed ? released - consumed : 0n, assignedDelta };
  }

  private checkpoint(w: WriterModel): void {
    const { newShares, creditDelta, assignedDelta } = this.checkpointView(w);
    w.shares = newShares;
    w.credit += creditDelta;
    w.assignedCum += assignedDelta;
    w.qSnap = this.qIndex;
    w.scaleSnap = this.scale;
    w.epoch = this.epoch;
  }

  // ------------------------------------------------------------------- actions
  // Each returns the exact collateral/quote wei the contract must move.

  /** writeAndList: collateral locked (ceil). */
  lockForWrite(amount: bigint): bigint {
    return mulDivUp(amount, this.collateralPerOption(), OPT);
  }

  /** cancelOffer: collateral released (floor). */
  releaseForCancel(amount: bigint): bigint {
    return mulDiv(amount, this.collateralPerOption(), OPT);
  }

  /** buy: writer takes on obligation. Returns exact premium paid (floor). */
  buy(writerAddr: string, amount: bigint, premiumPerOption: bigint): bigint {
    const w = this.writer(writerAddr);
    this.checkpoint(w);
    w.shares += mulDiv(amount, RAY, this.scale);
    this.totalOutstanding += amount;
    return mulDiv(amount, premiumPerOption, OPT);
  }

  /** exercise: returns exact payout pushed to the holder (floor). */
  exercise(amount: bigint, S: bigint): bigint {
    const p = this.payoutPerOption(S);
    const O = this.totalOutstanding;
    const scaleAfter = mulDiv(this.scale, O - amount, O);
    this.qIndex += p * (this.scale - scaleAfter);
    this.scale = scaleAfter;
    this.totalOutstanding = O - amount;
    if (this.totalOutstanding === 0n) {
      this.epochFinalQ.set(this.epoch, this.qIndex);
      this.epoch += 1n;
      this.scale = RAY;
      this.qIndex = 0n;
    }
    return mulDiv(amount, p, OPT);
  }

  /** buyToClose: returns collateral released; throws if beyond unassigned. */
  buyToClose(writerAddr: string, amount: bigint): bigint {
    const w = this.writer(writerAddr);
    this.checkpoint(w);
    const unassigned = mulDiv(w.shares, this.scale, RAY);
    if (amount > unassigned) throw new Error("model: ExceedsUnassigned");
    const sharesDelta = mulDivUp(amount, RAY, this.scale);
    w.shares = sharesDelta >= w.shares ? 0n : w.shares - sharesDelta;
    this.totalOutstanding -= amount;
    return mulDiv(amount, this.collateralPerOption(), OPT);
  }

  settle(S: bigint): bigint {
    this.settled = true;
    this.payoutPerOptionAtSettle = this.payoutPerOption(S);
    return this.payoutPerOptionAtSettle;
  }

  /** redeem: exact payout to holder (floor). */
  redeem(amount: bigint): bigint {
    this.totalOutstanding -= amount;
    return mulDiv(amount, this.payoutPerOptionAtSettle, OPT);
  }

  /** reclaim: exact collateral returned to the writer. */
  reclaim(writerAddr: string): bigint {
    const w = this.writer(writerAddr);
    this.checkpoint(w);
    if (this.settled && w.shares > 0n) {
      const open = mulDiv(w.shares, this.scale, RAY);
      const gross = mulDiv(open, this.collateralPerOption(), OPT);
      const deduction = mulDivUp(open, this.payoutPerOptionAtSettle, OPT);
      w.credit += gross > deduction ? gross - deduction : 0n;
      w.shares = 0n;
    }
    const amount = w.credit;
    w.credit = 0n;
    return amount;
  }

  /** Mirror of the writerState(seriesId, writer) view. */
  writerState(writerAddr: string): { unassignedOutstanding: bigint; assignedSoFar: bigint; releasedCollateral: bigint } {
    const w = this.writer(writerAddr);
    const { newShares, creditDelta, assignedDelta } = this.checkpointView(w);
    return {
      unassignedOutstanding: mulDiv(newShares, this.scale, RAY),
      assignedSoFar: w.assignedCum + assignedDelta,
      releasedCollateral: w.credit + creditDelta,
    };
  }
}

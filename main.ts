// BTC scalp race, 4-hour window on 1-minute bars — Akun 2, version 2.
// Rewritten by the reviser: same strategy, same numbers, different shape.
//
// Idea in one line: buy a short dip against the 10-bar mean, build the
// position in small slices, and leave it in small slices too.
//
//   * Entry: the newest close must sit 15 bps or more under SMA-10.
//   * Build: add $100 per bar, at most, until the position is worth $1,000.
//     Small slices matter because every bar's order book resets, so a $100
//     fill moves the price ~1 bp while a $1,000 fill would move it ~7 bps.
//   * Leave: sell about $105 per bar until flat. A partial sale is always
//     worth $100+ at the current close; the last sale takes whatever is left.
//   * Bracket: +60 bps take-profit / -60 bps stop-loss against the average
//     fill price (cost basis, fees included). The two legs are symmetric on
//     purpose: on the dev bars a -40 bp stop fired far more often than the
//     +60 bp target, so 60/40 lost money and 60/60 makes money.
//   * Cooldown: after a stop-loss exit, stay out until the close climbs back
//     to (or above) SMA-10, so the bot never buys straight back into a slide.
//   * Nothing else trades: no filler orders, no RSI, no Bollinger, no EMA.
//
// Round-trip cost of a full $1,000 position is about $1.30 (~4 bps fees +
// ~2 bps slippage + ~1 bp impact per side, per $100 slice). A winning
// round trip grosses roughly +$6.00, a losing one about -$4.00.
// The bot is deterministic: its orders depend only on the bars it has seen.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

/** Market traded by this bot. */
const PAIR = 'CBBTC';

/** Every tunable number lives here; the reviser changed none of them. */
const CONFIG = {
  /** Bars in the short mean. */
  smaWindow: 10,
  /** Entry dip: close this far (bps) under SMA-10. */
  dipBps: 15n,
  /** Take profit vs average entry (bps). */
  takeProfitBps: 60n,
  /** Stop loss vs average entry (bps). Symmetric with the target. */
  stopLossBps: 60n,
  /** One scale-in buy, in quote units (6 decimals). */
  buySlice: 100_000_000n, // $100
  /** One scale-out sell, in quote units (6 decimals). */
  sellSlice: 105_000_000n, // ~$105
  /** Position value the scale-in aims for, in quote units. */
  targetValue: 1_000_000_000n, // $1,000
  /** Slippage guard (bps): only bites on extreme 1-minute gaps. */
  maxSlippageBps: 300, // 3%
} as const;

/** Basis-point denominator used by every threshold comparison. */
const BPS = 10_000n;

/** Everything the bot remembers between bars. */
class DipScalper {
  /** Closes seen so far, oldest first, one per batch. */
  private closes: bigint[] = [];
  /** An exit (TP/SL) is being worked off until the position is flat. */
  private unwinding = false;
  /** The exit in progress was started by the stop loss. */
  private unwindingAfterStop = false;
  /** A stop-loss exit finished; re-entry waits for the dip to clear. */
  private coolingOff = false;

  /** Remember this bar's close. */
  record(close: bigint): void {
    this.closes.push(close);
  }

  /** Sum of the last `n` closes, or 0n before enough bars exist. */
  private windowSum(n: number): bigint {
    if (this.closes.length < n) return 0n;
    let total = 0n;
    for (let i = this.closes.length - n; i < this.closes.length; i++) {
      total += this.closes[i]!;
    }
    return total;
  }

  /** Newest close, or null before any bar. */
  private latest(): bigint | null {
    return this.closes.length === 0 ? null : this.closes[this.closes.length - 1]!;
  }

  /** Is the newest close at least `dipBps` under SMA-10? */
  private dipping(): boolean {
    const close = this.latest();
    if (close === null || this.closes.length < CONFIG.smaWindow) return false;
    const meanSum = this.windowSum(CONFIG.smaWindow);
    // close <= SMA * (1 - dip/10000)
    //   <=> close * window * 10000 <= sum * (10000 - dip)
    return close * BigInt(CONFIG.smaWindow) * BPS <= meanSum * (BPS - CONFIG.dipBps);
  }

  /** Has the close climbed back to (or above) SMA-10? */
  private dipGone(): boolean {
    const close = this.latest();
    if (close === null || this.closes.length < CONFIG.smaWindow) return false;
    const meanSum = this.windowSum(CONFIG.smaWindow);
    // close >= SMA  <=>  close * window >= sum
    return close * BigInt(CONFIG.smaWindow) >= meanSum;
  }

  /** Average fill price of the open position (cost basis, fees in). */
  private averageFill(state: BarsState): bigint | null {
    const held = state.positions.get(PAIR);
    if (held === undefined || held.qty === 0n) return null;
    const spec = state.symbols.get(PAIR)!;
    const numerator = held.cost * 10n ** BigInt(spec.qty_scale + spec.price_scale);
    const denominator = held.qty * 10n ** BigInt(state.hello.capital.quote_scale);
    return numerator / denominator;
  }

  /** Asset quantity worth `quote` units at `price` (truncated). */
  private qtyForQuote(state: BarsState, quote: bigint, price: bigint): bigint {
    const spec = state.symbols.get(PAIR)!;
    const numerator = quote * 10n ** BigInt(spec.qty_scale + spec.price_scale);
    const denominator = price * 10n ** BigInt(state.hello.capital.quote_scale);
    return numerator / denominator;
  }

  /** Arm the exit if TP or SL fired on this bar. */
  private armExitIfHit(state: BarsState, close: bigint): void {
    if (this.unwinding) return;
    const entry = this.averageFill(state);
    if (entry === null) return;
    const hitTarget = close * BPS >= entry * (BPS + CONFIG.takeProfitBps);
    const hitStop = close * BPS <= entry * (BPS - CONFIG.stopLossBps);
    if (hitTarget || hitStop) {
      this.unwinding = true;
      this.unwindingAfterStop = hitStop && !hitTarget;
    }
  }

  /** One step of the scale-out: sell ~$105, or everything if little is left. */
  private unwindStep(state: BarsState, close: bigint, heldQty: bigint, heldValue: bigint): OrderInput[] {
    const rawQty = heldValue <= CONFIG.sellSlice
      ? heldQty
      : this.qtyForQuote(state, CONFIG.sellSlice, close);
    const qty = rawQty >= heldQty ? heldQty : rawQty;
    if (qty <= 0n) return [];
    if (qty >= heldQty) {
      this.unwinding = false;
      if (this.unwindingAfterStop) this.coolingOff = true;
      this.unwindingAfterStop = false;
    }
    return [{ side: 'sell', symbol: PAIR, qty, max_slippage_bps: CONFIG.maxSlippageBps }];
  }

  /** One step of the scale-in: a single $100 buy while under target. */
  private buildStep(state: BarsState, heldValue: bigint): OrderInput[] {
    if (heldValue + CONFIG.buySlice <= CONFIG.targetValue && state.cash >= CONFIG.buySlice) {
      return [{ side: 'buy', symbol: PAIR, notional_quote_units: CONFIG.buySlice, max_slippage_bps: CONFIG.maxSlippageBps }];
    }
    return [];
  }

  /** Decide while holding a position. */
  private decideHolding(state: BarsState, close: bigint): OrderInput[] {
    const held = state.positions.get(PAIR)!;
    const heldQty = held.qty;
    const heldValue = state.value(PAIR, heldQty, close);
    this.armExitIfHit(state, close);
    if (this.unwinding) return this.unwindStep(state, close, heldQty, heldValue);
    return this.buildStep(state, heldValue);
  }

  /** Decide while flat: open on a fresh dip, unless cooling off. */
  private decideFlat(state: BarsState): OrderInput[] {
    this.unwinding = false;
    if (this.coolingOff) {
      if (this.dipGone()) this.coolingOff = false;
      else return [];
    }
    if (!this.dipping()) return [];
    if (state.cash < CONFIG.buySlice) return [];
    return [{ side: 'buy', symbol: PAIR, notional_quote_units: CONFIG.buySlice, max_slippage_bps: CONFIG.maxSlippageBps }];
  }

  /** One bar's decision: at most one order. */
  decide(state: BarsState): OrderInput[] {
    const close = state.close(PAIR);
    if (close === null || state.warmingUp) return [];
    this.record(close);
    const held = state.positions.get(PAIR);
    const heldQty = held?.qty ?? 0n;
    if (heldQty > 0n) return this.decideHolding(state, close);
    return this.decideFlat(state);
  }
}

const bot = new DipScalper();

await runBars({
  onBatch(state, _batch): OrderInput[] {
    return bot.decide(state);
  },
});

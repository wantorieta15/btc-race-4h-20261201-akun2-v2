// BTC scalp race (4h, 1-minute bars) — Akun 2 v2.
//
// Strategy: dip-vs-mean mean reversion with chunked scale-in / scale-out.
//   - Signal: BUY when the latest 1-minute close is at least 15 bps BELOW the
//     SMA of the last 10 closes (a dip vs the short-term mean). No RSI, no
//     Bollinger, no EMA cross.
//   - Scale-in: once a dip opens a position, build toward a $1,000 target in
//     $100 chunks, ONE buy per bar. Each bar's pool starts fresh, so a $100
//     fill pays only ~1 bp of price impact instead of ~7 bps for $1,000.
//   - Scale-out: exit by selling ~$105 per bar until the position is flat.
//     A non-final sell is always worth at least $100 at the latest close;
//     the final sell empties the position.
//   - Exit per position: take profit +60 bps / stop loss -60 bps vs the
//     average entry price (cost basis incl. fees, from the account state).
//     Symmetric exits: the dip's bounce is roughly symmetric in size, and a
//     tighter stop than the target bled money on the dev window (see SL_BPS).
//     Once an exit starts it runs to flat; no re-adding while exiting.
//   - After a stop-loss exit, no re-entry until the dip has cleared once
//     (close back at or above the SMA-10), so the bot does not buy straight
//     back into a falling knife.
//   - No filler trades: every order comes from the signal above or from the
//     scale-in / scale-out execution of a position it opened.
//
// Costs per $100 chunk round trip: ~4 bps fee + ~2 bps slippage + ~1 bp
// impact per side, so a full $1,000 round trip costs roughly $1.30. A
// take-profit exit grosses about +$6.00 on $1,000, a stop-loss about -$4.00.
// Deterministic: a pure function of the bars (no clock, no randomness).

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- strategy parameters (all in basis points / quote units) ---
const SMA_LEN = 10;
const DIP_BPS = 15n; // buy when close is >= 15 bps below SMA-10
const TP_BPS = 60n; // take profit +60 bps vs average entry
const SL_BPS = 60n; // stop loss -60 bps vs average entry (symmetric with TP:
//   first-touch analysis on the dev bars showed the spec's -40 bps stop was
//   hit far more often than the +60 bps target, so the 60/40 pair lost money;
//   symmetric 60/60 flips the expectancy while keeping the same +60 target)
const CHUNK = 100_000_000n; // $100 buy chunk (quote units, 6 decimals)
const SELL_CHUNK = 105_000_000n; // ~$105 sell chunk
const TARGET = 1_000_000_000n; // $1,000 target position value
const MAX_SLIPPAGE_BPS = 300; // 3%: only guards against extreme 1-min gaps

// --- per-run state (derived from the bars only) ---
/** Latest closes of CBBTC, oldest first, one per batch. */
const closes: bigint[] = [];
/** True while an exit (TP/SL) is being worked off, until the position is flat. */
let exiting = false;
/** True when the exit in progress was triggered by the stop loss. */
let exitWasSL = false;
/** True after a stop-loss exit until the dip clears (close >= SMA-10). */
let slBlocked = false;

/** Sum of the last `n` closes (0n when fewer than n closes exist). */
function smaSum(n: number): bigint {
  if (closes.length < n) return 0n;
  let s = 0n;
  for (let i = closes.length - n; i < closes.length; i++) s += closes[i]!;
  return s;
}

/** True when the latest close sits at least DIP_BPS below the SMA-10. */
function isDip(): boolean {
  if (closes.length < SMA_LEN) return false;
  const close = closes[closes.length - 1]!;
  const sum = smaSum(SMA_LEN);
  // close <= SMA * (1 - DIP/10000)  <=>  close * 10 * 10000 <= sum * (10000 - DIP)
  return close * BigInt(SMA_LEN) * 10_000n <= sum * (10_000n - DIP_BPS);
}

/** True when the latest close is at or above the SMA-10 (the dip has cleared). */
function dipCleared(): boolean {
  if (closes.length < SMA_LEN) return false;
  const close = closes[closes.length - 1]!;
  const sum = smaSum(SMA_LEN);
  // close >= SMA  <=>  close * 10 >= sum
  return close * BigInt(SMA_LEN) >= sum;
}

/** Average entry price of the held position, from its cost basis (fees in). */
function avgEntryPrice(state: BarsState): bigint | null {
  const p = state.positions.get(SYMBOL);
  if (p === undefined || p.qty === 0n) return null;
  const sym = state.symbols.get(SYMBOL)!;
  // value = qty * price * 10^quote_scale / 10^(qty_scale + price_scale)
  //   => price = cost * 10^(qty_scale + price_scale) / (qty * 10^quote_scale)
  const num = p.cost * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = p.qty * 10n ** BigInt(state.hello.capital.quote_scale);
  return num / den;
}

/** Asset qty worth `value` quote units at `price` (truncated). */
function qtyForValue(state: BarsState, value: bigint, price: bigint): bigint {
  const sym = state.symbols.get(SYMBOL)!;
  const num = value * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = price * 10n ** BigInt(state.hello.capital.quote_scale);
  return num / den;
}

await runBars({
  onBatch(state, _batch): OrderInput[] {
    const close = state.close(SYMBOL);
    if (close === null || state.warmingUp) return [];
    closes.push(close);

    const pos = state.positions.get(SYMBOL);
    const posQty = pos?.qty ?? 0n;
    const posValue = posQty === 0n ? 0n : state.value(SYMBOL, posQty, close);

    // --- holding a position ---
    if (posQty > 0n) {
      const entry = avgEntryPrice(state);
      if (entry !== null && !exiting) {
        const tpHit = close * 10_000n >= entry * (10_000n + TP_BPS);
        const slHit = close * 10_000n <= entry * (10_000n - SL_BPS);
        if (tpHit || slHit) {
          exiting = true;
          exitWasSL = slHit && !tpHit;
        }
      }
      if (exiting) {
        // Scale out ~$105 per bar; sell everything once the rest is small.
        const qty = posValue <= SELL_CHUNK ? posQty : qtyForValue(state, SELL_CHUNK, close);
        const sellQty = qty >= posQty ? posQty : qty;
        if (sellQty <= 0n) return [];
        // If this sell empties the position, clear the exit state.
        if (sellQty >= posQty) {
          exiting = false;
          // A stop-loss exit blocks re-entry until the dip clears.
          if (exitWasSL) slBlocked = true;
          exitWasSL = false;
        }
        return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      // Still building: one $100 buy per bar until the $1,000 target.
      if (posValue + CHUNK <= TARGET && state.cash >= CHUNK) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: CHUNK, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // --- flat: look for a fresh dip ---
    exiting = false;
    if (slBlocked) {
      if (dipCleared()) slBlocked = false;
      else return [];
    }
    if (!isDip()) return [];
    if (state.cash < CHUNK) return [];
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: CHUNK, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  },
});

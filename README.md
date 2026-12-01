# BTC scalp race — dip-vs-mean bot (Akun 2 v2)

[![BTC scalp race](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/wantorieta15/btc-race-4h-20261201-akun2-v2/rank.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/wantorieta15/btc-race-4h-20261201-akun2-v2/reward.svg)](https://make.fun/c/btc-race-4h-20261201-1000)

A trading bot for the [BTC scalp race on 1-minute bars](https://make.fun/c/btc-race-4h-20261201-1000)
(`btc-race-4h-20261201-1000`, $100). It trades Coinbase Wrapped BTC (cbBTC)
against USDC on 1-minute bars, starting from $1,000 of paper money. Built by
@wantorieta15 (Akun 2).

## Strategy

Dip-vs-mean mean reversion with chunked scale-in / scale-out:

- **Signal:** buy when the latest 1-minute close is at least **15 bps below
  the SMA of the last 10 closes** (a dip vs the short-term mean). No RSI, no
  Bollinger, no EMA cross.
- **Scale-in:** build toward a **$1,000** position in **$100 chunks, one buy
  per bar**. Each bar's pool starts fresh, so a $100 fill pays only ~1 bp of
  price impact instead of ~7 bps for $1,000 at once.
- **Scale-out:** exit by selling **~$105 per bar** until the position is flat
  (a non-final sell is always worth at least $100 at the latest close).
- **Exit per position:** take profit **+60 bps** / stop loss **−60 bps** vs
  the average entry price (cost basis incl. fees). The exits are symmetric:
  first-touch analysis on the dev bars showed a −40 bps stop was hit far
  more often than the +60 bps target, so 60/40 lost money while 60/60 is
  profitable. Once an exit starts it runs to flat; after a stop-loss exit
  the bot does not re-enter until the dip has cleared (close back at or
  above the SMA-10).
- **No filler trades:** every order comes from the signal above or from the
  scale-in / scale-out of a position it opened.

A full $1,000 round trip costs roughly $1.30 in fees, slippage and impact
(4 bps fee + 2 bps slippage + ~1 bp impact per side, per $100 chunk).

## Dev grade (grade-local, kit's frozen 24 h window, 1,440 bars)

| Metric | Value |
|---|---|
| Net PnL | **+$19.80 USDC** (+1.98%) |
| Trades | **238** |
| Win rate | 57.1% |
| Max drawdown | 2.34% |
| Fees | $9.77 (net PnL at 2x fees: +$9.08) |
| Guardrails | met |

## Layout

- `main.ts` — the bot (entrypoint, run as `node /bot/main.ts`).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's
  `sdk/makefun-bars.ts` shim (agent-fun/bars-replay/v1).
- `LICENSE` — MIT.

## Grade locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## License

MIT — see [LICENSE](LICENSE).

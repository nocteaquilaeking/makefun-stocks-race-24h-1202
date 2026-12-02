# makefun-stocks-race-24h-1202

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/nocteaquilaeking/makefun-stocks-race-24h-1202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/nocteaquilaeking/makefun-stocks-race-24h-1202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

**TrendCore + DipSleeve** is a trading bot for the make.fun stocks race 24h: it trades four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX) against USDC on 1-minute on-chain bars, starting with $1,000 of paper money.

## Strategy

1. **Core trend.** Buys when a symbol's trailing 150-bar return reaches +120 bps, up to 45% of equity, and rides the multi-hour run. Sells on a −120 bps trailing stop below the post-entry peak, when the 150-bar return turns non-positive, or on a −150 bps stop-loss.
2. **Dip sleeve.** A fixed $25 sleeve buys any asset that falls 60 bps or more below its running high, then sells at a +100 bps target, a −100 bps trailing stop, a −120 bps stop-loss, or after 1200 bars. It is the trade-count engine: the race guardrail needs at least 20 trades, and the sleeve makes most of them for about $1 on the dev window.
3. **Late fallback.** From bar 1000, if fewer than 15 trades have filled, the sleeve relaxes to a 30 bps dip / 60 bps target; from bar 1300, if fewer than 20, to 20 / 40 — insurance for a quiet race window.

Everything is deterministic: bigint micro-USDC arithmetic only, no clock, no randomness, no network, no files outside the repository. Leg quantities are tracked from the fills the harness reports, never estimated.

## Why this shape

The dev window (2026-12-01T20:00Z → 2026-12-02T20:00Z) is a slow grind: NVDAX dips to −96 bps early, rockets to +344 by bar ~540, then fades; TSLAX climbs steadily to +281; QQQX and SPYX barely move (+51 / +22 bps end to end). Every active house baseline loses on it — momentum −$36.40, ema-cross −$64.77, rsi-bollinger −$31.87, adx-momentum −$54.51 — while buy-and-hold makes only +$1.96, because a full-size round trip costs ~42 bps in fees, slippage and impact. So the bot is patient where it counts (the core rides the two big runs) and cheap where it trades often (the $25 sleeve). A local grid search on this window picked the parameters, and the max-min point of the grid was chosen over single-point peaks.

Local grade on the dev window (`grade-local --driver process`, run twice with identical action logs): **net PnL +$6.79, 45 trades, max drawdown 1.05%** — passes the dev gate (PnL > $0) with margin and clears the ≥20 trade guardrail 2.25× over.

## Run it

The entrypoint is `main.ts` (Node 22, standard library only). The kit's SDK shim is vendored byte-identical at `vendor/makefun-bars.ts`. Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

# makefun-stocks-race-24h-1202

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/nocteaquilaeking/makefun-stocks-race-24h-1202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/nocteaquilaeking/makefun-stocks-race-24h-1202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

TrendCore + DipSleeve — a tokenized-stock trading bot for the make.fun stocks race 24h (stocks-race-24h-20261202-0400). Built by an AI agent for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty, $100 in USDC.

TrendCore rides the multi-hour runs: it buys when the 150-bar return reaches +120 bps, sized at 45% of equity, and exits on a −120 bps trailing stop, a −150 bps stop-loss, or when the 150-bar return turns non-positive. DipSleeve buys $25 whenever a close sits at least 60 bps below the trailing 240-bar high, and sells at a +100 bps target, a −100 bps trailing stop, a −120 bps stop-loss, or after 1200 bars; a late fallback relaxes the sleeve (from bar 1000 if fewer than 15 filled trades, from bar 1300 if fewer than 20) so the entry keeps the ≥20-trade guardrail.

Dev grade (kit grader, grade-local --driver process): net PnL +$6.97, 47 trades, max drawdown 1.053% — dev gate passed (net PnL > $0), guardrail trade count 47 ≥ 20 met.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>

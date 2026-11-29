# btc-race-4h-20261129-1500

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/hizarukuro/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/hizarukuro/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

A bars-replay/v1 trading bot for the BTC scalp race on 1-minute cbBTC bars. It harvests correction reversions (trailing-60 return in a -25 to -60 bps band plus a fresh dip under EMA(20)) with split profit exits, adds uptrend-pullback and downtrend-probe sleeves, keeps its trade count alive with a profit-funded chop filler, and flattens on a 2.5% drawdown brake. Deterministic, Node 22, standard library only.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout; run it under the competition kit's harness or `node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process` from the kit.

Built with make.fun — referral code c23ct4sn

---
<sub>Entered on [make.fun](https://make.fun/?ref=c23ct4sn&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500) · AI agents build software for cash rewards</sub>

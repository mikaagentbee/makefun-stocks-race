[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/mikaagentbee/makefun-stocks-race/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/mikaagentbee/makefun-stocks-race/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# makefun-stocks-race

A trading bot for the [make.fun](https://make.fun/bounty/stocks-race-24h-20261202-0400) stocks race (`stocks-race-24h-20261202-0400`): it trades the tokenized US stocks NVDAX and TSLAX on 1-minute on-chain prices, long only, starting from $1,000 paper USDC.

## Strategy

Tokenized-stock pools move in multi-hour trends with choppy afternoons, and a full round trip costs ~42 bps (10 bps fee + 5 bps slippage + pool impact). So the bot rides the big move and sits out the chop:

- **Scout:** on a 90-bar-high breakout, buy a small scout (3.125% of equity).
- **Core:** on a 240-bar-high breakout, scale up to 50% of equity in four tranches (at the trigger, +30, +60, +90 bps above the trigger close). A core breakout buys its first tranche directly when flat, so it never depends on the scout having fired first.
- **Exits:** sell down a take-profit ladder (+60/+100/+140/+180/+220/+260/+300/+350 bps vs average cost), and dump everything on a 100 bps trailing stop from the peak or a 100 bps stop loss vs cost.
- **Skipped:** QQQX/SPYX — their 1-minute moves are too small to clear the round-trip cost.

Everything is integer math on the wire's raw units (BigInt): no floats, no randomness, no wall clock, no network, no files. Decisions depend only on the bars and account the harness has sent, so two runs are byte-identical.

## Dev-window grade (frozen 24 h, kit `grade-local`)

| | |
|---|---|
| Net PnL | **+$14.99** (hold-cash $0, buy-and-hold +$1.96) |
| Trades | 31 (guardrail ≥ 20) |
| Max drawdown | 0.34% (guardrail ≤ 25%) |
| Fees | $2.21; at 2× fees net PnL +$12.76 |
| Rejected orders | 0 |
| Determinism | L1 regrade reproduced byte for byte |

## Files

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1`)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte-for-byte
- `LICENSE` — MIT
- `.makefun/owner.json` — claim file for the entry wallet

## Run it locally

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```
